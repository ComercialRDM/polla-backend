const crypto = require('crypto');
const express = require('express');
const rateLimit = require('express-rate-limit');
const pool = require('../db');
const { BLOQUEOS, conBloqueo } = require('../utils/bloqueo');
const { registrarEvento: registrarAlerta } = require('../services/alertaService');
const { obtenerIp } = require('../utils/request');
const { enviarCorreoBoletaOficial } = require('../services/emailService');
const {
    manychatRequest, cargarCamposCache, SUBSCRIBER_ID_COPIA_CONTROL, NUMERO_COPIA_CONTROL,
} = require('../services/manychatService');
const { interno: { resolverSubscriber, suscripcionCancelada, nombreSaludo, verificarSecreto } } = require('./rifaEnvio');

// Envío de las BOLETAS OFICIALES del sorteo (nueva fecha: 29-ene-2027, Resolución
// Edusuerte 103 del 1-dic-2026). Mismo número de boleta, nuevo diseño.
//
// Reglas de seguridad (todas se validan aquí, no solo en el operador):
//  - Nada sale a clientes si rifa_config.oficial_envio <> 'activo' (interruptor).
//  - Cada envío a clientes pertenece a un LOTE aprobado (lista cerrada de clientes).
//  - Antes del primer lote de cada tipo debe existir una PRUEBA de ese tipo en el
//    número de control con respuesta registrada (el botón llegó y funcionó).
//  - El lote se DETIENE solo si los fallos superan el 5 % (mínimo 2) o si un
//    cliente reporta "Hay un error".
//  - Quien canceló la suscripción en ManyChat (rifa_cancelados) no recibe nada.
//  - Las imágenes oficiales vienen pregeneradas y con su sha256 (carga verificada).
//
// Tipos: 'oficial' (plantilla sorteo_boleta_oficial, imagen en el encabezado) y
// 'ajuste' (plantilla sorteo_boleta_oficial_ajuste, clientes con una boleta anulada).

pool.query(`
    CREATE TABLE IF NOT EXISTS rifa_boletas_oficiales (
        numero INTEGER PRIMARY KEY,
        imagen BYTEA NOT NULL,
        pdf BYTEA,
        sha256 CHAR(64) NOT NULL,
        token_publico CHAR(48) NOT NULL UNIQUE,
        anulada BOOLEAN NOT NULL DEFAULT FALSE,
        ajuste_total NUMERIC,
        ajuste_corresponden INTEGER,
        wa_estado VARCHAR(20) NOT NULL DEFAULT 'pendiente',
        wa_enviado_en TIMESTAMPTZ,
        correo_estado VARCHAR(20) NOT NULL DEFAULT 'pendiente',
        correo_enviado_en TIMESTAMPTZ,
        respuesta VARCHAR(20),
        respondido_en TIMESTAMPTZ,
        cargada_en TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS rifa_oficial_lotes (
        id SERIAL PRIMARY KEY,
        tipo VARCHAR(20) NOT NULL,
        claves TEXT[] NOT NULL,
        canales TEXT[] NOT NULL,
        estado VARCHAR(20) NOT NULL DEFAULT 'aprobado',
        motivo TEXT,
        aprobado_por VARCHAR(80),
        creado_en TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        actualizado_en TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS rifa_oficial_envios (
        id SERIAL PRIMARY KEY,
        lote_id INTEGER,
        clave VARCHAR(40) NOT NULL,
        tipo VARCHAR(20) NOT NULL,
        canal VARCHAR(10) NOT NULL,
        destino VARCHAR(200) NOT NULL,
        subscriber_id VARCHAR(40),
        numeros INTEGER[] NOT NULL,
        anuladas INTEGER[] NOT NULL DEFAULT '{}',
        es_prueba BOOLEAN NOT NULL DEFAULT FALSE,
        estado VARCHAR(20) NOT NULL,
        detalle TEXT,
        token CHAR(48) UNIQUE,
        enviado_en TIMESTAMPTZ,
        imagenes_en TIMESTAMPTZ,
        respuesta VARCHAR(20),
        respondido_en TIMESTAMPTZ,
        actor VARCHAR(80),
        creado_en TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS rifa_oficial_envios_sub ON rifa_oficial_envios (subscriber_id, creado_en DESC);
    CREATE INDEX IF NOT EXISTS rifa_oficial_envios_lote ON rifa_oficial_envios (lote_id);
`).catch((err) => console.error('[rifa-oficial] Error migrando:', err.message));

const BACKEND = () => process.env.BACKEND_URL || 'https://polla-backend-cz6u.onrender.com';
const urlImagen = (token) => `${BACKEND()}/api/rifa/oficial/${token}.jpg`;
const TIPOS = new Set(['oficial', 'ajuste']);
const CANALES = new Set(['whatsapp', 'correo']);
const MAX_POR_LLAMADA = 10;

const CAMPOS = [
    { name: 'rifa_nombre', description: 'Sorteo iPhone: nombre del cliente' },
    { name: 'rifa_boletas', description: 'Sorteo iPhone: números de boleta oficiales (ej. 087 y 088)' },
    { name: 'rifa_boleta_url', description: 'Sorteo iPhone: URL de la imagen de la primera boleta oficial (referencia; la plantilla no lleva imagen)' },
    { name: 'rifa_ajuste_factura', description: 'Sorteo iPhone (ajuste): factura(s) con boleta adicional' },
    { name: 'rifa_ajuste_total', description: 'Sorteo iPhone (ajuste): total de la(s) factura(s)' },
    { name: 'rifa_ajuste_corresponden', description: 'Sorteo iPhone (ajuste): boletas que corresponden' },
    { name: 'rifa_ajuste_anulada', description: 'Sorteo iPhone (ajuste): boleta(s) anulada(s)' },
];

const n3 = (n) => String(n).padStart(3, '0');
const unir = (t) => (t.length <= 1 ? (t[0] || '') : `${t.slice(0, -1).join(', ')} y ${t[t.length - 1]}`);
const pesos = (v) => `$${Math.round(Number(v)).toLocaleString('es-CO').replace(/,/g, '.')}`;
const cel10 = (v) => String(v || '').replace(/[^0-9]/g, '').slice(-10);
const celularValido = (v) => /^3[0-9]{9}$/.test(cel10(v));
const correoValido = (c) => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(c || '').trim());

async function config(clave) {
    const { rows } = await pool.query('SELECT valor, actualizado_en FROM rifa_config WHERE clave = $1', [clave]);
    return rows[0] || null;
}
async function guardarConfig(clave, valor) {
    await pool.query(
        `INSERT INTO rifa_config (clave, valor) VALUES ($1, $2)
         ON CONFLICT (clave) DO UPDATE SET valor = EXCLUDED.valor, actualizado_en = NOW()`, [clave, valor]
    );
}
const claveFlow = (tipo) => (tipo === 'ajuste' ? 'flow_ns_oficial_ajuste' : 'flow_ns_oficial');

// Un cliente = una cédula (o, si no tiene, su celular). Incluye las boletas
// oficiales anuladas (las del ajuste de Aranjuez) aparte de las válidas.
const SQL_CLIENTES = `
    WITH b AS (
        SELECT rb.numero, rb.factura, rb.sede, rb.nombre, rb.cedula, rb.celular, rb.correo,
               COALESCE(NULLIF(TRIM(rb.cedula), ''), 'cel:' || RIGHT(REGEXP_REPLACE(COALESCE(rb.celular, ''), '[^0-9]', '', 'g'), 10)) AS clave,
               o.anulada AS of_anulada, o.wa_estado, o.correo_estado, o.token_publico, o.ajuste_total, o.ajuste_corresponden
        FROM rifa_boletas rb JOIN rifa_boletas_oficiales o ON o.numero = rb.numero
        WHERE NOT rb.anulada OR o.anulada
    )
    SELECT clave, MIN(nombre) AS nombre,
           ARRAY_AGG(DISTINCT RIGHT(REGEXP_REPLACE(celular, '[^0-9]', '', 'g'), 10)) FILTER (WHERE COALESCE(celular, '') <> '') AS celulares,
           ARRAY_AGG(DISTINCT LOWER(TRIM(correo))) FILTER (WHERE COALESCE(correo, '') <> '') AS correos,
           COALESCE(ARRAY_AGG(numero ORDER BY numero) FILTER (WHERE NOT of_anulada), '{}') AS numeros,
           COALESCE(ARRAY_AGG(numero ORDER BY numero) FILTER (WHERE of_anulada), '{}') AS anuladas,
           ARRAY_AGG(DISTINCT factura) AS facturas, ARRAY_AGG(DISTINCT sede) AS sedes,
           BOOL_AND(wa_estado = 'pendiente') AS wa_pendiente, BOOL_AND(correo_estado = 'pendiente') AS correo_pendiente,
           JSON_AGG(JSON_BUILD_OBJECT('numero', numero, 'factura', factura, 'total', ajuste_total, 'corresponden', ajuste_corresponden))
               FILTER (WHERE of_anulada) AS ajuste
    FROM b GROUP BY clave`;

async function clientes(claves) {
    const { rows } = await pool.query(`SELECT * FROM (${SQL_CLIENTES}) c ${claves ? 'WHERE clave = ANY($1::text[])' : ''}`, claves ? [claves] : []);
    const { rows: canc } = await pool.query('SELECT celular FROM rifa_cancelados');
    const cancelados = new Set(canc.map((r) => cel10(r.celular)));
    return rows.map((c) => ({ ...c, cancelado: (c.celulares || []).some((x) => cancelados.has(x)) }));
}

// FILTRO 1 (datos), aplicado en el servidor al crear el lote y otra vez justo antes
// de enviar a cada cliente. Devuelve la lista de problemas (vacía = puede enviarse).
function problemasCliente(c, tipo, canales) {
    const p = [];
    if (c.cancelado) p.push('canceló la suscripción (no se le envía nada)');
    if (!c.numeros.length) p.push('sin boletas oficiales válidas');
    if (tipo === 'oficial' && c.anuladas.length) p.push('tiene boletas anuladas: va en el lote de ajuste');
    if (tipo === 'ajuste' && !c.anuladas.length) p.push('no tiene boletas anuladas: va en un lote normal');
    if ((c.celulares || []).length > 1) p.push(`tiene ${c.celulares.length} celulares distintos`);
    if ((c.correos || []).length > 1) p.push(`tiene ${c.correos.length} correos distintos`);
    const puedeWa = canales.includes('whatsapp') && (c.celulares || []).length === 1 && celularValido(c.celulares[0]);
    const puedeCorreo = canales.includes('correo') && (c.correos || []).length === 1 && correoValido(c.correos[0]);
    if (!puedeWa && !puedeCorreo) p.push('sin celular ni correo válidos para los canales del lote');
    return p;
}

function valoresCampos(c, tipo) {
    const v = { rifa_nombre: nombreSaludo(c.nombre), rifa_boletas: unir(c.numeros.map(n3)) };
    if (tipo === 'oficial') v.rifa_boleta_url = urlImagen(c.tokens[c.numeros[0]]);
    if (tipo === 'ajuste') {
        const aj = [...(c.ajuste || [])].sort((a, b) => a.numero - b.numero);
        // Una línea por factura (dos anuladas de la misma factura no la repiten).
        const fac = [...new Map(aj.map((a) => [String(a.factura), a])).values()];
        const boletasTxt = (n) => `${n} boleta${Number(n) === 1 ? '' : 's'}`;
        const resp = fac.length > 1 ? ', respectivamente' : '';
        v.rifa_ajuste_factura = unir(fac.map((a) => String(a.factura)));
        v.rifa_ajuste_total = unir(fac.map((a) => pesos(a.total))) + resp;
        const cs = fac.map((a) => Number(a.corresponden));
        v.rifa_ajuste_corresponden = fac.length > 1 && cs.every((x) => x === cs[0])
            ? `${boletasTxt(cs[0])} por cada factura`
            : fac.length > 1 ? `${unir(cs.map(String))} boletas, respectivamente` : boletasTxt(cs[0]);
        v.rifa_ajuste_anulada = unir(aj.map((a) => n3(a.numero)));
    }
    return v;
}

async function conTokens(c) {
    const { rows } = await pool.query('SELECT numero, token_publico FROM rifa_boletas_oficiales WHERE numero = ANY($1::int[])',
        [[...c.numeros, ...c.anuladas]]);
    return { ...c, tokens: Object.fromEntries(rows.map((r) => [r.numero, r.token_publico])) };
}

async function asegurarCampos() {
    let campos = await cargarCamposCache();
    for (const c of CAMPOS) {
        if (!campos.find((f) => f.name === c.name)) {
            const r = await manychatRequest('/fb/page/createCustomField', { caption: c.name, type: 'text', description: c.description });
            if (r?.status !== 'success') throw new Error(`No se pudo crear el campo ${c.name} en ManyChat: ${JSON.stringify(r)}`);
            campos = await cargarCamposCache();
        }
    }
    return campos;
}

async function enviarWhatsApp(c, { tipo, prueba, actor, loteId }) {
    const flow = await config(claveFlow(tipo));
    if (!flow) throw new Error(`Falta configurar ${claveFlow(tipo)}`);
    const destino = prueba ? NUMERO_COPIA_CONTROL : c.celulares[0];
    const { rows: [envio] } = await pool.query(
        `INSERT INTO rifa_oficial_envios (lote_id, clave, tipo, canal, destino, numeros, anuladas, es_prueba, estado, actor)
         VALUES ($1, $2, $3, 'whatsapp', $4, $5, $6, $7, 'enviando', $8) RETURNING id`,
        [loteId || null, c.clave, tipo, destino, c.numeros, c.anuladas, prueba, actor]
    );
    try {
        const subscriberId = prueba ? SUBSCRIBER_ID_COPIA_CONTROL : await resolverSubscriber({ celular: c.celulares[0], nombre: c.nombre }, actor);
        await pool.query('UPDATE rifa_oficial_envios SET subscriber_id = $2 WHERE id = $1', [envio.id, String(subscriberId)]);
        if (!prueba) {
            const cancelado = await suscripcionCancelada(subscriberId);
            if (cancelado) {
                await pool.query(`UPDATE rifa_oficial_envios SET estado = 'cancelado', detalle = $2 WHERE id = $1`, [envio.id, cancelado]);
                await pool.query(`UPDATE rifa_boletas_oficiales SET wa_estado = 'cancelado' WHERE numero = ANY($1::int[])`, [[...c.numeros, ...c.anuladas]]);
                return { canal: 'whatsapp', estado: 'cancelado', detalle: cancelado };
            }
        }
        const campos = await asegurarCampos();
        for (const [nombre, valor] of Object.entries(valoresCampos(c, tipo))) {
            const campo = campos.find((f) => f.name === nombre);
            const r = await manychatRequest('/fb/subscriber/setCustomField', { subscriber_id: subscriberId, field_id: campo.id, field_value: valor });
            if (r?.status !== 'success') throw new Error(`setCustomField ${nombre}: ${JSON.stringify(r)}`);
        }
        const r = await manychatRequest('/fb/sending/sendFlow', { subscriber_id: subscriberId, flow_ns: flow.valor });
        if (r?.status !== 'success') throw new Error(`sendFlow: ${JSON.stringify(r)}`);
        await pool.query(`UPDATE rifa_oficial_envios SET estado = 'enviado', enviado_en = NOW() WHERE id = $1`, [envio.id]);
        if (!prueba) {
            await pool.query(`UPDATE rifa_boletas_oficiales SET wa_estado = 'enviado', wa_enviado_en = NOW() WHERE numero = ANY($1::int[])`,
                [[...c.numeros, ...c.anuladas]]);
            await pool.query(`INSERT INTO rifa_eventos (numero, accion, detalle, actor) SELECT unnest($1::int[]), 'oficial_whatsapp_enviado', $2, $3`,
                [[...c.numeros, ...c.anuladas], `Boleta oficial (${tipo}) enviada a ${destino}${loteId ? ` · lote ${loteId}` : ''}`, actor]);
        }
        return { canal: 'whatsapp', estado: 'enviado' };
    } catch (err) {
        const msg = String(err.message).slice(0, 500);
        await pool.query(`UPDATE rifa_oficial_envios SET estado = 'fallido', detalle = $2 WHERE id = $1`, [envio.id, msg]);
        if (!prueba) await pool.query(`UPDATE rifa_boletas_oficiales SET wa_estado = 'fallido' WHERE numero = ANY($1::int[])`, [[...c.numeros, ...c.anuladas]]);
        return { canal: 'whatsapp', estado: 'fallido', detalle: msg };
    }
}

async function enviarCorreo(c, { tipo, prueba, actor, loteId, destinoPrueba }) {
    const destino = prueba ? destinoPrueba : c.correos[0];
    const token = crypto.randomBytes(24).toString('hex');
    const { rows: [envio] } = await pool.query(
        `INSERT INTO rifa_oficial_envios (lote_id, clave, tipo, canal, destino, numeros, anuladas, es_prueba, estado, token, actor)
         VALUES ($1, $2, $3, 'correo', $4, $5, $6, $7, 'enviando', $8, $9) RETURNING id`,
        [loteId || null, c.clave, tipo, destino || '', c.numeros, c.anuladas, prueba, token, actor]
    );
    try {
        if (!correoValido(destino)) throw new Error(`Correo inválido: ${destino}`);
        const { rows: imgs } = await pool.query(
            'SELECT numero, imagen, pdf FROM rifa_boletas_oficiales WHERE numero = ANY($1::int[]) ORDER BY numero', [c.numeros] // las anuladas no se envían
        );
        const adjuntos = imgs.flatMap((b) => [
            { filename: `boleta_oficial_${n3(b.numero)}.jpg`, content: b.imagen, contentType: 'image/jpeg' },
            ...(b.pdf ? [{ filename: `boleta_oficial_${n3(b.numero)}.pdf`, content: b.pdf, contentType: 'application/pdf' }] : []),
        ]);
        const info = await enviarCorreoBoletaOficial({
            destinatario: destino, esPrueba: prueba, tipo, adjuntos,
            valores: valoresCampos({ ...c, tokens: {} }, tipo === 'oficial' ? 'correo' : tipo),
            linkOk: `${BACKEND()}/api/rifa/oficial/correo/${token}?r=ok`,
            linkError: `${BACKEND()}/api/rifa/oficial/correo/${token}?r=error`,
        });
        if (!(info.accepted || []).length) throw new Error(`El servidor de correo no aceptó el destinatario: ${JSON.stringify(info.rejected)}`);
        await pool.query(`UPDATE rifa_oficial_envios SET estado = 'enviado', enviado_en = NOW(), detalle = $2 WHERE id = $1`,
            [envio.id, String(info.response || '').slice(0, 200)]);
        if (!prueba) {
            await pool.query(`UPDATE rifa_boletas_oficiales SET correo_estado = 'enviado', correo_enviado_en = NOW() WHERE numero = ANY($1::int[])`,
                [[...c.numeros, ...c.anuladas]]);
            await pool.query(`INSERT INTO rifa_eventos (numero, accion, detalle, actor) SELECT unnest($1::int[]), 'oficial_correo_enviado', $2, $3`,
                [[...c.numeros, ...c.anuladas], `Boleta oficial (${tipo}) enviada por correo${loteId ? ` · lote ${loteId}` : ''}`, actor]);
        }
        return { canal: 'correo', estado: 'enviado' };
    } catch (err) {
        const msg = `${err.code || ''} ${err.message}`.trim().slice(0, 400);
        await pool.query(`UPDATE rifa_oficial_envios SET estado = 'fallido', detalle = $2 WHERE id = $1`, [envio.id, msg]);
        if (!prueba) await pool.query(`UPDATE rifa_boletas_oficiales SET correo_estado = 'fallido' WHERE numero = ANY($1::int[])`, [[...c.numeros, ...c.anuladas]]);
        return { canal: 'correo', estado: 'fallido', detalle: msg };
    }
}

// ── Autenticación del operador ───────────────────────────────────────────────
// La clave del operador nunca se guarda: en rifa_config solo está su sha256
// ('oficial_operador_sha256'), que se carga junto con las imágenes oficiales.
async function verificarOperador(req, res, next) {
    const cfg = await config('oficial_operador_sha256');
    const recibido = crypto.createHash('sha256').update(String(req.get('X-Oficial-Operador') || '')).digest('hex');
    const ok = !!cfg && cfg.valor.length === 64 && crypto.timingSafeEqual(Buffer.from(recibido), Buffer.from(cfg.valor));
    if (!ok) {
        const ip = obtenerIp(req);
        console.warn(`[rifa-seguridad] Clave de operador inválida en ${req.originalUrl} · IP ${ip}`);
        registrarAlerta('RIFA_SECRETO_INVALIDO', { ip, descripcion: `Clave de operador inválida (boletas oficiales) desde ${ip}` });
        return res.status(401).json({ success: false });
    }
    req.actor = `operador:${String(req.get('X-Oficial-Actor') || 'sin-nombre').slice(0, 40)}`;
    return next();
}

const operador = express.Router();
operador.use(rateLimit({ windowMs: 15 * 60 * 1000, limit: 300, standardHeaders: true, legacyHeaders: false }), verificarOperador);

// GET /resumen — estado general, configuración y lotes
operador.get('/resumen', async (req, res) => {
    try {
        const { rows: [carga] } = await pool.query(
            `SELECT COUNT(*)::int AS boletas, COUNT(*) FILTER (WHERE anulada)::int AS anuladas,
                    COUNT(*) FILTER (WHERE pdf IS NOT NULL)::int AS con_pdf FROM rifa_boletas_oficiales`
        );
        const { rows: wa } = await pool.query('SELECT wa_estado AS estado, COUNT(*)::int AS boletas FROM rifa_boletas_oficiales GROUP BY 1');
        const { rows: co } = await pool.query('SELECT correo_estado AS estado, COUNT(*)::int AS boletas FROM rifa_boletas_oficiales GROUP BY 1');
        const { rows: resp } = await pool.query(
            'SELECT respuesta, COUNT(*)::int AS boletas FROM rifa_boletas_oficiales WHERE respuesta IS NOT NULL GROUP BY 1'
        );
        const { rows: lotes } = await pool.query(
            `SELECT l.id, l.tipo, l.canales, l.estado, l.motivo, l.aprobado_por, l.creado_en, CARDINALITY(l.claves) AS clientes,
                    COUNT(e.id) FILTER (WHERE e.estado = 'enviado')::int AS enviados,
                    COUNT(e.id) FILTER (WHERE e.estado = 'fallido')::int AS fallidos,
                    COUNT(e.id) FILTER (WHERE e.estado = 'cancelado')::int AS cancelados
             FROM rifa_oficial_lotes l LEFT JOIN rifa_oficial_envios e ON e.lote_id = l.id
             GROUP BY l.id ORDER BY l.id`
        );
        const { rows: pruebas } = await pool.query(
            `SELECT id, tipo, canal, destino, estado, detalle, enviado_en, imagenes_en, respuesta, respondido_en, creado_en
             FROM rifa_oficial_envios WHERE es_prueba ORDER BY creado_en DESC LIMIT 20`
        );
        return res.json({
            success: true,
            interruptor: (await config('oficial_envio'))?.valor || 'pausado',
            flow_ns_oficial: (await config('flow_ns_oficial'))?.valor || null,
            flow_ns_oficial_ajuste: (await config('flow_ns_oficial_ajuste'))?.valor || null,
            flow_ns_oficial_confirmar: (await config('flow_ns_oficial_confirmar'))?.valor || null,
            carga, whatsapp: wa, correo: co, respuestas: resp, lotes, pruebas,
        });
    } catch (err) {
        console.error('[rifa-oficial] resumen:', err.message);
        return res.status(500).json({ success: false, error: 'Error interno' });
    }
});

// POST /config — body: { flow_ns_oficial?, flow_ns_oficial_ajuste?, interruptor?: 'activo'|'pausado' }
operador.post('/config', async (req, res) => {
    const b = req.body || {};
    for (const k of ['flow_ns_oficial', 'flow_ns_oficial_ajuste', 'flow_ns_oficial_confirmar']) {
        if (b[k] === undefined) continue;
        if (!/^content[0-9_]+$/.test(String(b[k]))) return res.status(400).json({ success: false, error: `${k} inválido` });
        await guardarConfig(k, String(b[k]));
    }
    if (b.interruptor !== undefined) {
        if (!['activo', 'pausado'].includes(b.interruptor)) return res.status(400).json({ success: false, error: 'interruptor inválido' });
        await guardarConfig('oficial_envio', b.interruptor);
    }
    return res.json({ success: true });
});

// GET /clientes?tipo=oficial — lista con el resultado del filtro 1 (para armar lotes)
operador.get('/clientes', async (req, res) => {
    const tipo = TIPOS.has(req.query.tipo) ? req.query.tipo : 'oficial';
    const canales = ['whatsapp', 'correo'];
    const lista = (await clientes()).map((c) => ({
        clave: c.clave, nombre: c.nombre, celulares: c.celulares, correos: c.correos, numeros: c.numeros, anuladas: c.anuladas,
        facturas: c.facturas, sedes: c.sedes, wa_pendiente: c.wa_pendiente, correo_pendiente: c.correo_pendiente,
        cancelado: c.cancelado, problemas: problemasCliente(c, tipo, canales),
    }));
    return res.json({ success: true, tipo, clientes: lista });
});

// POST /prueba — body: { tipo, clave, canal: 'whatsapp'|'correo', correo_prueba? }
// Envía el mensaje de ese cliente al número de control (o al correo de prueba)
// sin marcar nada como enviado.
operador.post('/prueba', async (req, res) => {
    const { tipo = 'oficial', clave, canal = 'whatsapp', correo_prueba: correoPrueba } = req.body || {};
    if (!TIPOS.has(tipo) || !CANALES.has(canal)) return res.status(400).json({ success: false, error: 'tipo o canal inválido' });
    const [c] = await clientes([String(clave || '')]);
    if (!c) return res.status(404).json({ success: false, error: 'Cliente no encontrado' });
    const cc = await conTokens(c);
    const r = canal === 'whatsapp'
        ? await enviarWhatsApp(cc, { tipo, prueba: true, actor: req.actor })
        : await enviarCorreo(cc, { tipo, prueba: true, actor: req.actor, destinoPrueba: String(correoPrueba || '') });
    return res.json({ success: r.estado === 'enviado', resultado: r, destino: canal === 'whatsapp' ? 'número de control' : correoPrueba });
});

// POST /lotes — body: { tipo, claves: [...], canales: ['whatsapp','correo'], dry_run }
// Crea un lote aprobado con una lista cerrada de clientes. Rechaza el lote entero
// si algún cliente no pasa el filtro 1 o ya está en otro lote activo.
operador.post('/lotes', async (req, res) => {
    const { tipo = 'oficial', claves = [], canales = ['whatsapp'], dry_run: dryRun = true } = req.body || {};
    if (!TIPOS.has(tipo) || !Array.isArray(claves) || !claves.length || claves.length > 60
        || !Array.isArray(canales) || !canales.length || !canales.every((x) => CANALES.has(x))) {
        return res.status(400).json({ success: false, error: 'Lote inválido (tipo, 1 a 60 claves, canales whatsapp/correo)' });
    }
    const unicas = [...new Set(claves.map(String))];
    const lista = await clientes(unicas);
    const encontrados = new Set(lista.map((c) => c.clave));
    const { rows: enOtro } = await pool.query(
        `SELECT DISTINCT UNNEST(claves) AS clave FROM rifa_oficial_lotes WHERE estado IN ('aprobado', 'enviando', 'detenido')`
    );
    const ocupadas = new Set(enOtro.map((r) => r.clave));
    const revision = unicas.map((k) => {
        const c = lista.find((x) => x.clave === k);
        if (!c) return { clave: k, problemas: ['no existe o no tiene boletas oficiales cargadas'] };
        const p = problemasCliente(c, tipo, canales);
        if (ocupadas.has(k)) p.push('ya está en otro lote activo');
        if (canales.includes('whatsapp') && !c.wa_pendiente) p.push('ya se le envió por WhatsApp');
        if (canales.includes('correo') && !c.correo_pendiente && !canales.includes('whatsapp')) p.push('ya se le envió por correo');
        return { clave: k, nombre: c.nombre, numeros: c.numeros, anuladas: c.anuladas, problemas: p };
    });
    const conProblemas = revision.filter((r) => r.problemas.length);
    if (conProblemas.length || dryRun) {
        return res.status(conProblemas.length ? 422 : 200).json({
            success: !conProblemas.length, dry_run: !!dryRun, clientes: unicas.length, encontrados: encontrados.size, revision,
        });
    }
    const { rows: [lote] } = await pool.query(
        `INSERT INTO rifa_oficial_lotes (tipo, claves, canales, aprobado_por) VALUES ($1, $2, $3, $4) RETURNING id`,
        [tipo, unicas, canales, req.actor]
    );
    return res.json({ success: true, lote_id: lote.id, clientes: unicas.length, revision });
});

// GET /lotes/:id — detalle por cliente
operador.get('/lotes/:id', async (req, res) => {
    const { rows: [lote] } = await pool.query('SELECT * FROM rifa_oficial_lotes WHERE id = $1', [Number(req.params.id)]);
    if (!lote) return res.status(404).json({ success: false });
    const { rows: envios } = await pool.query(
        `SELECT id, clave, canal, destino, numeros, anuladas, estado, detalle, enviado_en, imagenes_en, respuesta, respondido_en
         FROM rifa_oficial_envios WHERE lote_id = $1 AND NOT es_prueba ORDER BY id`, [lote.id]
    );
    return res.json({ success: true, lote, envios });
});

operador.post('/lotes/:id/detener', async (req, res) => {
    await pool.query(`UPDATE rifa_oficial_lotes SET estado = 'detenido', motivo = $2, actualizado_en = NOW() WHERE id = $1 AND estado <> 'terminado'`,
        [Number(req.params.id), `Detenido por ${req.actor}: ${String(req.body?.motivo || '').slice(0, 200)}`]);
    return res.json({ success: true });
});

// Reanudar un lote detenido (después de revisar el motivo con el responsable).
operador.post('/lotes/:id/reanudar', async (req, res) => {
    const { rowCount } = await pool.query(
        `UPDATE rifa_oficial_lotes SET estado = 'enviando', motivo = $2, actualizado_en = NOW() WHERE id = $1 AND estado = 'detenido'`,
        [Number(req.params.id), `Reanudado por ${req.actor}`]
    );
    return res.json({ success: rowCount === 1 });
});

async function pruebaValidada(tipo, canal) {
    if (canal === 'correo') {
        const { rows } = await pool.query(
            `SELECT 1 FROM rifa_oficial_envios WHERE es_prueba AND canal = 'correo' AND tipo = $1 AND respuesta IS NOT NULL LIMIT 1`, [tipo]
        );
        return rows.length > 0;
    }
    const flow = await config(claveFlow(tipo));
    if (!flow) return false;
    let desde = flow.actualizado_en;
    let respuestas = ['ok', 'error', 'duda', 'entendido'];
    if (tipo === 'oficial') {
        // El normal necesita también el flow de confirmación, y la prueba debe haber
        // llegado hasta él (respuesta ok/error, que solo existen en ese flow).
        const confirmar = await config('flow_ns_oficial_confirmar');
        if (!confirmar) return false;
        if (confirmar.actualizado_en > desde) desde = confirmar.actualizado_en;
        respuestas = ['ok', 'error'];
    }
    // La prueba debe ser posterior al último cambio de los flow_ns.
    const { rows } = await pool.query(
        `SELECT 1 FROM rifa_oficial_envios WHERE es_prueba AND canal = 'whatsapp' AND tipo = $1
           AND respuesta = ANY($3::text[]) AND creado_en > $2 LIMIT 1`, [tipo, desde, respuestas]
    );
    return rows.length > 0;
}

// POST /lotes/:id/avanzar — body: { cantidad } (máx. 10). Envía a los siguientes
// clientes del lote que aún no tienen envío. Se llama repetidamente.
operador.post('/lotes/:id/avanzar', async (req, res) => {
    if ((await config('oficial_envio'))?.valor !== 'activo') {
        return res.status(409).json({ success: false, error: 'El envío oficial está en pausa (interruptor).' });
    }
    const cantidad = Math.min(Math.max(Number(req.body?.cantidad) || 5, 1), MAX_POR_LLAMADA);
    const r = await conBloqueo(BLOQUEOS.ENVIO_OFICIAL, async () => {
        const { rows: [lote] } = await pool.query('SELECT * FROM rifa_oficial_lotes WHERE id = $1', [Number(req.params.id)]);
        if (!lote) return { error: 'Lote no existe', status: 404 };
        if (!['aprobado', 'enviando'].includes(lote.estado)) return { error: `Lote ${lote.estado}${lote.motivo ? `: ${lote.motivo}` : ''}`, status: 409 };
        for (const canal of lote.canales) {
            if (!(await pruebaValidada(lote.tipo, canal))) {
                return { error: `Falta la prueba de ${canal} (${lote.tipo}) con respuesta registrada en el número/correo de control.`, status: 409 };
            }
        }
        await pool.query(`UPDATE rifa_oficial_lotes SET estado = 'enviando', actualizado_en = NOW() WHERE id = $1`, [lote.id]);
        const { rows: hechos } = await pool.query('SELECT DISTINCT clave FROM rifa_oficial_envios WHERE lote_id = $1 AND NOT es_prueba', [lote.id]);
        const yaHechos = new Set(hechos.map((h) => h.clave));
        const siguientes = lote.claves.filter((k) => !yaHechos.has(k)).slice(0, cantidad);
        const resultados = [];
        for (const k of siguientes) {
            const [c0] = await clientes([k]);
            const problemas = c0 ? problemasCliente(c0, lote.tipo, lote.canales) : ['ya no existe'];
            if (problemas.length) {
                await pool.query(
                    `INSERT INTO rifa_oficial_envios (lote_id, clave, tipo, canal, destino, numeros, estado, detalle, actor)
                     VALUES ($1, $2, $3, 'ninguno', '', $4, 'omitido', $5, $6)`,
                    [lote.id, k, lote.tipo, c0?.numeros || [], problemas.join('; '), req.actor]
                );
                resultados.push({ clave: k, estado: 'omitido', detalle: problemas });
                continue;
            }
            const c = await conTokens(c0);
            const canalesCliente = [];
            if (lote.canales.includes('whatsapp') && c.celulares?.length === 1 && celularValido(c.celulares[0]) && c.wa_pendiente) {
                canalesCliente.push(await enviarWhatsApp(c, { tipo: lote.tipo, prueba: false, actor: req.actor, loteId: lote.id }));
            }
            if (lote.canales.includes('correo') && c.correos?.length === 1 && correoValido(c.correos[0]) && c.correo_pendiente) {
                canalesCliente.push(await enviarCorreo(c, { tipo: lote.tipo, prueba: false, actor: req.actor, loteId: lote.id }));
            }
            resultados.push({ clave: k, nombre: c.nombre, numeros: c.numeros, canales: canalesCliente });
            await new Promise((ok) => setTimeout(ok, 1500));
        }
        // Parada automática: fallos > 5 % del lote (mínimo 2).
        const { rows: [st] } = await pool.query(
            `SELECT COUNT(*) FILTER (WHERE estado = 'fallido')::int AS fallidos FROM rifa_oficial_envios WHERE lote_id = $1 AND NOT es_prueba`, [lote.id]
        );
        const limite = Math.max(2, Math.ceil(lote.claves.length * 0.05));
        let estado = 'enviando';
        if (st.fallidos >= limite) {
            estado = 'detenido';
            await pool.query(`UPDATE rifa_oficial_lotes SET estado = 'detenido', motivo = $2, actualizado_en = NOW() WHERE id = $1`,
                [lote.id, `Parada automática: ${st.fallidos} envíos fallidos (límite ${limite})`]);
        } else if (lote.claves.every((k) => yaHechos.has(k) || siguientes.includes(k))) {
            estado = 'terminado';
            await pool.query(`UPDATE rifa_oficial_lotes SET estado = 'terminado', actualizado_en = NOW() WHERE id = $1`, [lote.id]);
        }
        return { resultados, estado_lote: estado, pendientes: lote.claves.length - yaHechos.size - siguientes.length };
    });
    if (r.ocupado) return res.status(409).json({ success: false, error: 'Ya hay un envío oficial en curso.' });
    if (r.valor.error) return res.status(r.valor.status).json({ success: false, error: r.valor.error });
    return res.json({ success: true, ...r.valor });
});

// ── Público: /api/rifa/oficial ───────────────────────────────────────────────
const publicRouter = express.Router();
publicRouter.use(rateLimit({ windowMs: 60 * 1000, limit: 300, standardHeaders: true, legacyHeaders: false }));
publicRouter.use('/operador', operador);

// Envuelve los handlers públicos: un error de BD responde 500 en vez de tumbar el proceso.
const seguro = (fn) => async (req, res) => {
    try { return await fn(req, res); } catch (err) {
        console.error('[rifa-oficial] ruta pública:', err.message);
        if (!res.headersSent) res.status(500).send('Error temporal. Intenta de nuevo en unos minutos.');
    }
};

publicRouter.get('/:token.jpg', seguro(async (req, res) => {
    if (!/^[0-9a-f]{48}$/.test(req.params.token)) return res.status(404).end();
    const { rows } = await pool.query('SELECT imagen FROM rifa_boletas_oficiales WHERE token_publico = $1', [req.params.token]);
    if (!rows.length) return res.status(404).end();
    res.set('Content-Type', 'image/jpeg');
    res.set('Cache-Control', 'private, max-age=86400');
    return res.send(rows[0].imagen);
}));

// Registra la respuesta en el envío y en las boletas; un "error" detiene el lote.
async function registrarRespuesta(envio, respuesta) {
    await pool.query(`UPDATE rifa_oficial_envios SET respuesta = $2, respondido_en = NOW() WHERE id = $1`, [envio.id, respuesta]);
    if (envio.es_prueba) return;
    const todas = [...envio.numeros, ...(envio.anuladas || [])];
    await pool.query(`UPDATE rifa_boletas_oficiales SET respuesta = $2, respondido_en = NOW() WHERE numero = ANY($1::int[])`, [todas, respuesta]);
    await pool.query(`INSERT INTO rifa_eventos (numero, accion, detalle, actor) SELECT unnest($1::int[]), $2, $3, 'cliente'`,
        [todas, `oficial_respuesta_${respuesta}`, `Canal ${envio.canal}`]);
    if (respuesta === 'error' && envio.lote_id) {
        await pool.query(
            `UPDATE rifa_oficial_lotes SET estado = 'detenido', motivo = $2, actualizado_en = NOW() WHERE id = $1 AND estado IN ('aprobado', 'enviando')`,
            [envio.lote_id, `Parada automática: el cliente ${envio.clave} reportó un error en sus datos`]
        );
    }
}

const PAUSA_ANTES_DE_CONFIRMAR = Number(process.env.RIFA_PAUSA_CONFIRMAR_MS || 6000);

// Envía las imágenes en tandas de 5 (con muchas boletas ManyChat tarda más de 10 s).
// Si una tanda falla, deja imagenes_en en NULL para que el siguiente botón reintente.
async function enviarImagenes(envio, numeros, respuesta) {
    try {
        const { rows } = await pool.query('SELECT token_publico FROM rifa_boletas_oficiales WHERE numero = ANY($1::int[]) ORDER BY numero', [numeros]);
        for (let i = 0; i < rows.length; i += 5) {
            const r = await manychatRequest('/fb/sending/sendContent', {
                subscriber_id: envio.subscriber_id,
                data: { version: 'v2', content: { type: 'whatsapp', messages: rows.slice(i, i + 5).map((b) => ({ type: 'image', url: urlImagen(b.token_publico) })) } },
            }, 'POST', 45000);
            if (r?.status !== 'success') throw new Error(`sendContent tanda ${i / 5 + 1}: ${JSON.stringify(r).slice(0, 300)}`);
        }
        // La pregunta "¿Tus datos están correctos?" sale DESPUÉS de las boletas, desde
        // un flow aparte; la pausa deja que WhatsApp entregue las imágenes primero.
        if (envio.tipo === 'oficial' && ['ver', 'duda'].includes(respuesta)) {
            const confirmar = await config('flow_ns_oficial_confirmar');
            if (!confirmar) throw new Error('Falta flow_ns_oficial_confirmar');
            await new Promise((ok) => setTimeout(ok, PAUSA_ANTES_DE_CONFIRMAR));
            const f = await manychatRequest('/fb/sending/sendFlow', { subscriber_id: envio.subscriber_id, flow_ns: confirmar.valor });
            if (f?.status !== 'success') throw new Error(`sendFlow confirmar: ${JSON.stringify(f).slice(0, 300)}`);
        }
        if (!envio.es_prueba) {
            await pool.query(`INSERT INTO rifa_eventos (numero, accion, detalle, actor) SELECT unnest($1::int[]), 'oficial_imagenes_enviadas', $2, 'cliente'`,
                [numeros, `Botón ${respuesta}`]);
        }
    } catch (err) {
        console.error(`[rifa-oficial] imágenes envío ${envio.id}:`, err.message);
        await pool.query(`UPDATE rifa_oficial_envios SET imagenes_en = NULL, detalle = $2 WHERE id = $1`,
            [envio.id, `Error enviando imágenes: ${err.message}`.slice(0, 500)]).catch(() => {});
    }
}

// POST /webhook/respuesta — lo llama el flow de ManyChat en cada botón.
// body: { subscriber_id, respuesta: 'ver' | 'ok' | 'error' | 'duda' | 'entendido' }.
// Las plantillas son solo texto (ManyChat no permite una imagen distinta por contacto
// en el encabezado), así que el sistema envía TODAS las imágenes la primera vez que el
// cliente toca un botón. 'ver' ("Ver mis boletas") solo envía las imágenes —puede
// reenviarlas si pasaron 2 min— y no cuenta como respuesta; las demás se registran.
// Se registra y se responde a ManyChat de inmediato; las imágenes salen después.
publicRouter.post('/webhook/respuesta', verificarSecreto, async (req, res) => {
    try {
        const respuesta = ['ver', 'ok', 'error', 'duda', 'entendido'].includes(req.body?.respuesta) ? req.body.respuesta : 'duda';
        const { rows: [envio] } = await pool.query(
            `SELECT *, (imagenes_en IS NULL OR imagenes_en < NOW() - INTERVAL '2 minutes') AS puede_reenviar
               FROM rifa_oficial_envios WHERE subscriber_id = $1 AND canal = 'whatsapp' AND estado = 'enviado'
             ORDER BY creado_en DESC LIMIT 1`, [String(req.body?.subscriber_id || '')]
        );
        if (!envio) return res.json({ success: false, mensaje: 'sin_envio' });
        let numeros = [];
        if (!envio.imagenes_en || (respuesta === 'ver' && envio.puede_reenviar)) {
            // Reserva el envío de imágenes (evita duplicados si el cliente toca dos botones seguidos).
            const { rowCount } = await pool.query(
                `UPDATE rifa_oficial_envios SET imagenes_en = NOW() WHERE id = $1
                   AND (imagenes_en IS NULL OR ($2 AND imagenes_en < NOW() - INTERVAL '2 minutes'))`, [envio.id, respuesta === 'ver']);
            if (rowCount) numeros = [...envio.numeros]; // solo las válidas: las anuladas no se envían
        }
        if (respuesta !== 'ver') await registrarRespuesta(envio, respuesta);
        res.json({ success: true, imagenes: numeros.length });
        if (numeros.length) await enviarImagenes(envio, numeros, respuesta);
        return undefined;
    } catch (err) {
        console.error('[rifa-oficial] webhook respuesta:', err.message);
        if (!res.headersSent) res.status(500).json({ success: false });
        return undefined;
    }
});

// Enlaces del correo: GET /correo/:token?r=ok|error muestra una página con un botón
// de confirmación; la respuesta solo se registra con el POST de ese botón. Así los
// antivirus de correo que abren los enlaces automáticamente no registran nada (un
// "error" falso detendría el lote).
const paginaCorreo = (titulo, texto, extra = '') => `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>Sorteo iPhone 18 Pro</title></head><body style="font-family:Arial,sans-serif;background:#fafafa;margin:0;padding:40px 16px">
<div style="max-width:480px;margin:0 auto;background:#fff;border-radius:16px;padding:32px;text-align:center;box-shadow:0 2px 12px rgba(0,0,0,.06)">
<h1 style="color:#b8860b">${titulo}</h1><p style="font-size:16px;color:#27272a">${texto}</p>${extra}
<p style="color:#71717a;font-size:12px;margin-top:32px">La Retoucherie de Manuela · Sorteo iPhone 18 Pro · viernes 29 de enero de 2027, 3:00 p. m.</p></div></body></html>`;

async function envioCorreoPorToken(token) {
    if (!/^[0-9a-f]{48}$/.test(token)) return null;
    const { rows: [envio] } = await pool.query(`SELECT * FROM rifa_oficial_envios WHERE token = $1 AND canal = 'correo'`, [token]);
    return envio || null;
}

publicRouter.get('/correo/:token', seguro(async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.set('Referrer-Policy', 'same-origin'); // así el botón envía su propio Origin
    const envio = await envioCorreoPorToken(req.params.token);
    if (!envio) return res.status(404).send(paginaCorreo('Enlace no válido', 'Este enlace no es válido.'));
    if (envio.respuesta) {
        return res.send(paginaCorreo('Respuesta recibida', 'Ya registramos tu respuesta. Si necesitas algo más, escríbenos por WhatsApp al 323 383 3253.'));
    }
    const ok = req.query.r === 'ok';
    const boton = (r, texto, color) => `<form method="post" action="${req.params.token}" style="margin:24px 0 0">
<input type="hidden" name="r" value="${r}"><button type="submit" style="background:${color};color:#fff;font-weight:bold;font-size:16px;border:0;padding:14px 26px;border-radius:999px;cursor:pointer">${texto}</button></form>`;
    return res.send(ok
        ? paginaCorreo('Confirma tus datos', 'Toca el botón para confirmar que tus datos (nombre, cédula, factura y correo) están correctos.',
            boton('ok', '✅ Confirmar: mis datos están bien', '#22c55e'))
        : paginaCorreo('¿Hay un error en tus datos?', 'Toca el botón para avisarnos. Revisaremos tus datos y te contactaremos.',
            boton('error', '❌ Sí, hay un error', '#ef4444')));
}));

publicRouter.post('/correo/:token', express.urlencoded({ extended: false, limit: '1kb' }), seguro(async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const envio = await envioCorreoPorToken(req.params.token);
    if (!envio) return res.status(404).send(paginaCorreo('Enlace no válido', 'Este enlace no es válido.'));
    const respuesta = req.body?.r === 'ok' ? 'ok' : 'error';
    if (!envio.respuesta) await registrarRespuesta(envio, respuesta);
    return res.send(respuesta === 'ok'
        ? paginaCorreo('¡Listo! 🍀', 'Tus boletas oficiales quedaron confirmadas. ¡Mucha suerte en el sorteo!')
        : paginaCorreo('Gracias por avisarnos', 'Revisaremos tus datos y te contactaremos. Si quieres, escríbenos por WhatsApp al 323 383 3253.'));
}));

module.exports = { publicRouter };
