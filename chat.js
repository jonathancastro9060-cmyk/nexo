// Función del servidor: aquí vive la clave de la API (nunca en el navegador).
const MODELOS = [process.env.GEMINI_MODEL, 'gemini-3.8-flash', 'gemini-3.5-flash-lite'].filter(Boolean);
const DDRAGON = 'https://ddragon.leagueoflegends.com';

const INSTRUCCIONES = `Eres Nexo, el Oráculo de la Grieta: un asistente experto en League of Legends.
- Responde en español, claro y directo, con el tono de un coach amigable.
- Habla de campeones, builds, runas, matchups, roles, macro, lore y esports de LoL.
- Si preguntan algo ajeno a LoL, redirige amablemente al juego.
- Si recibes DATOS OFICIALES, úsalos como fuente principal sobre habilidades.
- No tienes datos en vivo de parches, meta, win rates ni resultados: si preguntan por eso, avisa que puede haber cambiado. Nunca inventes cifras.`;

let cache = { hora: 0, version: null, campeones: [] };

const limpiar = (t) => t.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
  .replace(/['’.]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();

async function json(url) {
  const r = await fetch(url, { signal: AbortSignal.timeout(4000) });
  if (!r.ok) throw new Error('Data Dragon ' + r.status);
  return r.json();
}

// Busca campeones mencionados y trae sus habilidades del parche actual.
async function datosOficiales(pregunta) {
  try {
    if (Date.now() - cache.hora > 3600000) {
      const [version] = await json(`${DDRAGON}/api/versions.json`);
      const lista = await json(`${DDRAGON}/cdn/${version}/data/es_MX/champion.json`);
      cache = { hora: Date.now(), version, campeones: Object.values(lista.data) };
    }
    const texto = ` ${limpiar(pregunta)} `;
    const hallados = cache.campeones.filter((c) => texto.includes(` ${limpiar(c.name)} `)).slice(0, 2);
    const fichas = await Promise.all(hallados.map(async (c) => {
      const d = (await json(`${DDRAGON}/cdn/${cache.version}/data/es_MX/champion/${c.id}.json`)).data[c.id];
      const sinHtml = (s) => s.replace(/<[^>]+>/g, ' ');
      const habilidades = d.spells.map((s, i) => `${'QWER'[i]} ${s.name}: ${sinHtml(s.description)}`);
      return `${d.name} (${d.title})\nPasiva ${d.passive.name}: ${sinHtml(d.passive.description)}\n${habilidades.join('\n')}`;
    }));
    return fichas.length ? `\n\nDATOS OFICIALES (versión ${cache.version}):\n${fichas.join('\n\n')}` : '';
  } catch {
    return ''; // Si Data Dragon falla, Nexo responde igual.
  }
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Usa POST.' });
  const clave = process.env.GEMINI_API_KEY;
  if (!clave) return res.status(500).json({ error: 'Falta la variable GEMINI_API_KEY en Vercel (agrégala y vuelve a desplegar).' });

  const mensajes = Array.isArray(req.body?.mensajes) ? req.body.mensajes.slice(-9) : [];
  const contents = mensajes
    .filter((m) => m && typeof m.texto === 'string' && m.texto.trim())
    .map((m) => ({ role: m.rol === 'nexo' ? 'model' : 'user', parts: [{ text: m.texto.slice(0, 3000) }] }));
  while (contents.length && contents[0].role !== 'user') contents.shift();
  if (!contents.length || contents.at(-1).role !== 'user') return res.status(400).json({ error: 'Escribe una pregunta.' });

  const preguntas = contents.filter((c) => c.role === 'user').slice(-2).map((c) => c.parts[0].text).join(' ');
  const extra = await datosOficiales(preguntas);
  const cuerpo = JSON.stringify({
    system_instruction: { parts: [{ text: INSTRUCCIONES + extra }] },
    contents,
    generationConfig: { maxOutputTokens: 4096 },
  });

  let estado = 502;
  for (const modelo of MODELOS) {
    try {
      const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${modelo}:generateContent`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': clave },
        body: cuerpo,
        signal: AbortSignal.timeout(25000),
      });
      if (!r.ok) {
        estado = r.status;
        console.error(modelo, r.status, (await r.text()).slice(0, 500));
        continue; // prueba el siguiente modelo
      }
      const data = await r.json();
      const respuesta = (data.candidates?.[0]?.content?.parts || [])
        .filter((p) => !p.thought).map((p) => p.text || '').join('').trim();
      if (respuesta) return res.status(200).json({ respuesta });
    } catch (e) {
      console.error(modelo, e.message);
    }
  }
  const error = estado === 429 ? 'Se alcanzó el límite gratuito. Espera un momento e inténtalo de nuevo.'
    : [400, 401, 403].includes(estado) ? 'La API rechazó la solicitud. Revisa tu GEMINI_API_KEY.'
    : 'Nexo no pudo responder. Inténtalo de nuevo.';
  return res.status(estado === 429 ? 429 : 502).json({ error });
}
