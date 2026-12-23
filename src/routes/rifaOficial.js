const crypto = require('crypto');
const express = require('express');
const rateLimit = require('express-rate-limit');
const speakeasy = require('speakeasy');
const pool = require('../db');
const rifaAuth = require('../middleware/rifaAuth');
const { BLOQUEOS, conBloqueo } = require('../utils/bloqueo');
const { registrarEvento: registrarAlerta } = require('../services/alertaService');
const { obtenerIp } = require('../utils/request');
const { enviarCorreoBoletaOficial, enviarCorreoBoletasNuevas, enviarCorreoRecordatorioOficial } = require('../services/emailService');
const { pdfDeJpeg, completarOficialesFaltantes, boletasSinOficial, contarSinOficial } = require('../services/rifaOficialImagen');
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
//  - El lote se DETIENE solo si los fallos llegan al 2 % de sus clientes (mínimo 1;
//    RIFA_OFICIAL_MAX_FALLOS_PCT) o si un
//    cliente reporta "Hay un error".
//  - Quien canceló la suscripción en ManyChat (rifa_cancelados) no recibe nada.
//  - Las imágenes oficiales vienen pregeneradas y con su sha256 (carga verificada).
//
// Tipos: 'oficial' (plantilla sorteo_boleta_oficial, imagen en el encabezado),
// 'ajuste' (plantilla sorteo_boleta_oficial_ajuste, clientes con una boleta anulada) y
// 'nuevas' (plantilla sorteo_boletas_nuevas_util): boletas emitidas EN VIVO después de
// la reemisión. Solo lleva las boletas oficiales del cliente que siguen pendientes por
// los dos canales, de cortes horarios ya cerrados, y solo en horario de oficina; los
// envíos marcan únicamente esas boletas. Partición por cliente (ver particion()): quien
// ya recibió algo → todas sus pendientes van en 'nuevas'; quien nunca recibió nada y
// solo tiene boletas en vivo → 'nuevas' (no 'oficial'); quien nunca recibió nada y
// tiene alguna de la reemisión → 'oficial'.
//
// Regla del concurso: todo lote va por WhatsApp Y correo (canales obligatorios). Un
// cliente que solo tenga uno de los dos datos válidos recibe por el que tenga, y eso
// se muestra en la propuesta y en la revisión del lote.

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
    ALTER TABLE rifa_oficial_envios ADD COLUMN IF NOT EXISTS atendido_en TIMESTAMPTZ;
    ALTER TABLE rifa_oficial_envios ADD COLUMN IF NOT EXISTS atendido_por VARCHAR(80);
    ALTER TABLE rifa_oficial_envios ADD COLUMN IF NOT EXISTS atendido_nota TEXT;
    CREATE TABLE IF NOT EXISTS rifa_oficial_retenidas (
        numero INTEGER PRIMARY KEY,
        motivo TEXT NOT NULL,
        actor VARCHAR(80),
        creado_en TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS rifa_oficial_tandas_rec (
        id SERIAL PRIMARY KEY,
        caso CHAR(1) NOT NULL,
        claves TEXT[] NOT NULL,
        estado VARCHAR(20) NOT NULL DEFAULT 'aprobada',
        motivo TEXT,
        aprobado_por VARCHAR(80),
        creado_en TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        actualizado_en TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS rifa_oficial_recordatorios (
        id SERIAL PRIMARY KEY,
        tanda_id INTEGER,
        clave VARCHAR(40) NOT NULL,
        caso CHAR(1) NOT NULL,
        canal VARCHAR(10) NOT NULL,
        destino VARCHAR(200) NOT NULL DEFAULT '',
        envio_id INTEGER,
        es_prueba BOOLEAN NOT NULL DEFAULT FALSE,
        estado VARCHAR(20) NOT NULL,
        detalle TEXT,
        actor VARCHAR(80),
        enviado_en TIMESTAMPTZ,
        creado_en TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS rifa_oficial_recordatorios_clave ON rifa_oficial_recordatorios (clave);
    -- Ronda 1 = primer recordatorio; ronda 2 = segundo (solo a quien recibió el primero y sigue sin responder).
    ALTER TABLE rifa_oficial_tandas_rec ADD COLUMN IF NOT EXISTS ronda SMALLINT NOT NULL DEFAULT 1;
    ALTER TABLE rifa_oficial_recordatorios ADD COLUMN IF NOT EXISTS ronda SMALLINT NOT NULL DEFAULT 1;
    ALTER TABLE rifa_oficial_lotes ADD COLUMN IF NOT EXISTS numeros INTEGER[];
    -- TRUE = oficial generada en vivo por el backend (boleta nueva, no de la reemisión).
    ALTER TABLE rifa_boletas_oficiales ADD COLUMN IF NOT EXISTS en_vivo BOOLEAN NOT NULL DEFAULT FALSE;
`).catch((err) => console.error('[rifa-oficial] Error migrando:', err.message))
    // Protecciones de integridad (historial de solo agregar, boletas sin borrado, registro de cambios).
    .then(() => require('../services/rifaAuditoria').asegurarAuditoria())
    .then((r) => r && console.log(`[rifa-auditoria] ${r.instaladas ? 'instaladas' : 'activas'}${r.ok ? '' : ' — FALTAN: ' + r.faltan.join(', ')}`))
    .catch((err) => console.error('[rifa-auditoria] Error instalando protecciones:', err.message));

const BACKEND = () => process.env.BACKEND_URL || 'https://polla-backend-cz6u.onrender.com';
const urlImagen = (token) => `${BACKEND()}/api/rifa/oficial/${token}.jpg`;
const TIPOS = new Set(['oficial', 'ajuste', 'nuevas']);
const CANALES = new Set(['whatsapp', 'correo']);
// Regla del concurso: los lotes van SIEMPRE por los dos canales.
const CANALES_LOTE = ['whatsapp', 'correo'];
const canalesCompletos = (c) => Array.isArray(c) && c.length === 2 && CANALES_LOTE.every((x) => c.includes(x));
const MAX_POR_LLAMADA = 10;
const PAUSA_ENTRE_CLIENTES = Number(process.env.RIFA_PAUSA_ENTRE_CLIENTES_MS || 1500);
// Parada automática: el lote/tanda se detiene al llegar a este % de fallos sobre sus clientes
// (decisión del usuario 15-dic: 2 %; en un lote de 50 = 1 fallo).
const MAX_FALLOS_PCT = Number(process.env.RIFA_OFICIAL_MAX_FALLOS_PCT || 2);
const limiteFallos = (n) => Math.max(1, Math.ceil((n * MAX_FALLOS_PCT) / 100));

const CAMPOS = [
    { name: 'rifa_nombre', description: 'Sorteo iPhone: nombre del cliente' },
    { name: 'rifa_boletas', description: 'Sorteo iPhone: números de boleta oficiales (ej. 087 y 088)' },
    { name: 'rifa_cantidad', description: 'Sorteo iPhone (boletas nuevas): cuántas boletas nuevas recibe (ej. 2)' },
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
// Excepción aprobada por el usuario (16-dic-2026), SOLO para estas cédulas: el cliente tiene
// dos correos distintos registrados y se le envía a los dos en el mismo correo.
const CORREOS_MULTIPLES = new Set(['22.447.686']); // Melba Arteaga (boletas 2 y 1098: guion vs guion bajo)
const multiCorreo = (c) => CORREOS_MULTIPLES.has(c.clave) && (c.correos || []).length > 1;
// Puede recibir por correo: un correo válido, o la excepción con todos válidos.
const correoOk = (c) => ((c.correos || []).length === 1 || multiCorreo(c)) && (c.correos || []).length > 0 && c.correos.every(correoValido);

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
const FLOWS = { oficial: 'flow_ns_oficial', ajuste: 'flow_ns_oficial_ajuste', nuevas: 'flow_ns_oficial_nuevas' };
const claveFlow = (tipo) => FLOWS[tipo] || 'flow_ns_oficial';

// Un cliente = una cédula (o, si no tiene, su celular). Incluye las boletas
// oficiales anuladas (las del ajuste de Aranjuez) aparte de las válidas.
const SQL_CLIENTES = `
    WITH b AS (
        SELECT rb.numero, rb.factura, rb.sede, rb.nombre, rb.cedula, rb.celular, rb.correo, rb.corte, rb.pago_pendiente, rb.revision_estado,
               COALESCE(NULLIF(TRIM(rb.cedula), ''), 'cel:' || RIGHT(REGEXP_REPLACE(COALESCE(rb.celular, ''), '[^0-9]', '', 'g'), 10)) AS clave,
               o.anulada AS of_anulada, o.wa_estado, o.correo_estado, o.token_publico, o.ajuste_total, o.ajuste_corresponden, o.en_vivo,
               (o.wa_estado = 'pendiente' AND o.correo_estado = 'pendiente') AS sin_enviar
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
               FILTER (WHERE of_anulada) AS ajuste,
           -- Oficiales válidas que no han salido por ningún canal (la partición entre
           -- 'oficial' y 'nuevas' se decide en clientes()).
           COALESCE(JSON_AGG(JSON_BUILD_OBJECT('numero', numero, 'corte', corte, 'pago_pendiente', pago_pendiente, 'en_vivo', en_vivo,
                                               'revision', revision_estado, 'factura', factura, 'sede', sede) ORDER BY numero)
               FILTER (WHERE NOT of_anulada AND sin_enviar), '[]') AS pendientes_info,
           COALESCE(BOOL_OR(of_anulada AND sin_enviar), FALSE) AS ajuste_pendiente,
           COALESCE(BOOL_OR(wa_estado = 'enviado' OR correo_estado = 'enviado'), FALSE) AS ya_recibio
    FROM b GROUP BY clave`;

async function clientes(claves) {
    const { rows } = await pool.query(`SELECT * FROM (${SQL_CLIENTES}) c ${claves ? 'WHERE clave = ANY($1::text[])' : ''}`, claves ? [claves] : []);
    const { rows: canc } = await pool.query('SELECT celular FROM rifa_cancelados');
    const cancelados = new Set(canc.map((r) => cel10(r.celular)));
    const { rows: ret } = await pool.query('SELECT numero, motivo FROM rifa_oficial_retenidas');
    const retenidas = new Map(ret.map((r) => [r.numero, r.motivo]));
    return rows.map((c) => ({
        ...c, ...particion(c), cancelado: (c.celulares || []).some((x) => cancelados.has(x)),
        retenidas: [...c.numeros, ...c.anuladas].filter((n) => retenidas.has(n)).map((n) => ({ numero: n, motivo: retenidas.get(n) })),
    }));
}

// Partición limpia entre 'oficial' y 'nuevas' (por cliente, sobre sus oficiales válidas
// pendientes por los dos canales):
//  - Ya recibió alguna boleta (WhatsApp o correo 'enviado'): TODAS sus pendientes son
//    nuevas, en vivo o no (p. ej. boletas cargadas a mano desde la reemisión).
//  - Nunca recibió nada y todas sus pendientes son en vivo: va en 'nuevas' y se excluye
//    del lote 'oficial'.
//  - Nunca recibió nada y tiene alguna pendiente no en vivo: va en 'oficial' (todas sus
//    boletas, como siempre) y se excluye de 'nuevas'.
function particion(c) {
    const pend = c.pendientes_info || [];
    const todasEnVivo = pend.length > 0 && pend.every((i) => i.en_vivo);
    const info = c.ya_recibio ? pend : pend.filter((i) => i.en_vivo);
    return {
        nuevas_info: info,
        nuevas: info.map((i) => i.numero),
        va_en_nuevas: !c.ya_recibio && todasEnVivo,
        reemision_pendiente: !c.ya_recibio && pend.some((i) => !i.en_vivo),
    };
}

// FILTRO 1 (datos), aplicado en el servidor al crear el lote y otra vez justo antes
// de enviar a cada cliente. Devuelve la lista de problemas (vacía = puede enviarse).
function problemasCliente(c, tipo, canales) {
    const p = [];
    if (c.cancelado) p.push('canceló la suscripción (no se le envía nada)');
    for (const r of c.retenidas || []) p.push(`boleta ${n3(r.numero)} retenida: ${r.motivo}`);
    if (!c.numeros.length) p.push(tipo === 'nuevas' ? 'sin boletas nuevas pendientes (de cortes cerrados)' : 'sin boletas oficiales válidas');
    if (tipo === 'oficial' && c.anuladas.length) p.push('tiene boletas anuladas: va en el lote de ajuste');
    if (tipo === 'oficial' && c.va_en_nuevas) p.push('va en un lote de boletas nuevas');
    if (tipo === 'ajuste' && !c.anuladas.length) p.push('no tiene boletas anuladas: va en un lote normal');
    if (tipo === 'nuevas') {
        if (c.ajuste_pendiente) p.push('tiene boletas anuladas sin el aviso de ajuste: va primero en el lote de ajuste');
        // Quien aún no recibió las boletas de la reemisión va primero en un lote 'oficial'
        // (ese mensaje explica la nueva fecha y lleva todas sus boletas, también las nuevas).
        if (c.reemision_pendiente) p.push('tiene boletas de la reemisión sin enviar: va primero en un lote oficial');
        for (const i of c.info_nuevas || []) if (i.revision === 'rechazada') p.push(`boleta ${n3(i.numero)} rechazada en la revisión`);
    }
    if ((c.celulares || []).length > 1) p.push(`tiene ${c.celulares.length} celulares distintos`);
    if ((c.correos || []).length > 1 && !multiCorreo(c)) p.push(`tiene ${c.correos.length} correos distintos`);
    const puedeWa = canales.includes('whatsapp') && (c.celulares || []).length === 1 && celularValido(c.celulares[0]);
    const puedeCorreo = canales.includes('correo') && correoOk(c);
    if (!puedeWa && !puedeCorreo) p.push('sin celular ni correo válidos para los canales del lote');
    return p;
}

// Por qué canales puede recibir el cliente (para mostrarlo en la propuesta y el lote).
function canalesCliente(c) {
    const r = [];
    if ((c.celulares || []).length === 1 && celularValido(c.celulares[0])) r.push('whatsapp');
    if (correoOk(c)) r.push('correo');
    return r;
}
const avisoCanal = (cc) => (cc.length === 1 ? `solo ${cc[0] === 'whatsapp' ? 'WhatsApp (sin correo válido)' : 'correo (sin celular válido)'}` : null);

// Vista del cliente para un tipo de lote. En 'nuevas' las boletas a enviar son SOLO las
// oficiales que siguen pendientes por los dos canales, de cortes ya cerrados y (si el
// lote ya fijó sus boletas al aprobarse) dentro de esa lista. Todas las funciones de
// envío trabajan sobre c.numeros, así que marcan únicamente esas boletas.
function paraTipo(c, tipo, { permitidas = null, ahora = new Date() } = {}) {
    if (!c || tipo !== 'nuevas') return c;
    const info = (c.nuevas_info || []).filter((i) => !permitidas || permitidas.has(i.numero));
    const cerradas = info.filter((i) => !i.corte || new Date(i.corte) <= ahora);
    const numeros = cerradas.map((i) => i.numero).sort((a, b) => a - b);
    return {
        ...c, numeros, anuladas: [], info_nuevas: cerradas, en_corte_abierto: info.length - cerradas.length,
        ya_recibidas: c.numeros.filter((n) => !(c.nuevas || []).includes(n)),
        wa_pendiente: numeros.length > 0, correo_pendiente: numeros.length > 0,
    };
}

// Triple verificación de duplicados (factura, cédula y nombre) de las boletas que se
// van a enviar, contra TODAS las boletas vigentes de las 3 sedes. Bloquea (problema):
// una factura que ya tiene otra boleta enviada, con boletas de dos orígenes o con más
// boletas de las que da su total. Solo avisa: la misma cédula en otras facturas (compra
// nueva legítima) o el mismo nombre con otra cédula.
async function verificarDuplicados(numeros) {
    const r = new Map();
    if (!numeros.length) return r;
    const { rows } = await pool.query(
        `WITH n AS (
            SELECT rb.numero, rb.sede, rb.factura, REGEXP_REPLACE(rb.factura, '[^0-9]', '', 'g') AS fd,
                   NULLIF(REGEXP_REPLACE(rb.cedula, '[^0-9]', '', 'g'), '') AS ced, UPPER(TRIM(rb.nombre)) AS nom
              FROM rifa_boletas rb WHERE rb.numero = ANY($1::int[]))
         SELECT n.numero, n.sede, n.factura,
                (SELECT ARRAY_AGG(x.numero ORDER BY x.numero) FROM rifa_boletas x LEFT JOIN rifa_boletas_oficiales o ON o.numero = x.numero
                  WHERE x.sede = n.sede AND REGEXP_REPLACE(x.factura, '[^0-9]', '', 'g') = n.fd AND x.numero <> n.numero AND NOT x.anulada
                    AND (o.wa_estado = 'enviado' OR o.correo_estado = 'enviado' OR x.envio_estado IN ('enviado', 'entregado'))) AS fac_enviadas,
                (SELECT COUNT(DISTINCT x.origen)::int FROM rifa_boletas x
                  WHERE x.sede = n.sede AND REGEXP_REPLACE(x.factura, '[^0-9]', '', 'g') = n.fd AND NOT x.anulada) AS origenes,
                (SELECT COUNT(*)::int FROM rifa_boletas x
                  WHERE x.sede = n.sede AND REGEXP_REPLACE(x.factura, '[^0-9]', '', 'g') = n.fd AND NOT x.anulada) AS en_factura,
                (SELECT FLOOR(f.total / 100000)::int FROM rifa_facturas f WHERE f.sede = n.sede AND f.numero_digitos = n.fd) AS corresponden,
                (SELECT ARRAY_AGG(DISTINCT x.sede || ' ' || x.factura) FROM rifa_boletas x
                  WHERE NOT x.anulada AND n.ced IS NOT NULL AND REGEXP_REPLACE(x.cedula, '[^0-9]', '', 'g') = n.ced
                    AND NOT (x.sede = n.sede AND REGEXP_REPLACE(x.factura, '[^0-9]', '', 'g') = n.fd)) AS otras_facturas,
                (SELECT ARRAY_AGG(DISTINCT x.cedula) FROM rifa_boletas x
                  WHERE NOT x.anulada AND UPPER(TRIM(x.nombre)) = n.nom
                    AND COALESCE(NULLIF(REGEXP_REPLACE(x.cedula, '[^0-9]', '', 'g'), ''), '-') <> COALESCE(n.ced, '-')) AS otras_cedulas
           FROM n`, [numeros]
    );
    for (const x of rows) {
        const problemas = [];
        const avisos = [];
        const fac = `${x.sede} ${x.factura}`;
        if ((x.fac_enviadas || []).length) problemas.push(`boleta ${n3(x.numero)}: la factura ${fac} ya tiene boleta(s) enviada(s) (${x.fac_enviadas.map(n3).join(', ')}), posible duplicado`);
        if (x.origenes > 1) problemas.push(`boleta ${n3(x.numero)}: la factura ${fac} tiene boletas de dos orígenes, posible duplicado`);
        if (x.corresponden !== null && x.corresponden !== undefined && x.en_factura > x.corresponden) {
            problemas.push(`boleta ${n3(x.numero)}: la factura ${fac} tiene ${x.en_factura} boletas y su total da ${x.corresponden}`);
        }
        if ((x.otras_facturas || []).length) avisos.push(`misma cédula en otras facturas: ${x.otras_facturas.join(', ')}`);
        if ((x.otras_cedulas || []).length) avisos.push(`mismo nombre con otra cédula: ${x.otras_cedulas.join(', ')}`);
        r.set(x.numero, { problemas, avisos });
    }
    return r;
}

const dupDe = (c, dup) => ({
    problemas: c.numeros.flatMap((n) => dup.get(n)?.problemas || []),
    avisos: [...new Set(c.numeros.flatMap((n) => dup.get(n)?.avisos || []))],
});

function valoresCampos(c, tipo) {
    const v = { rifa_nombre: nombreSaludo(c.nombre), rifa_boletas: unir(c.numeros.map(n3)) };
    if (tipo === 'nuevas') v.rifa_cantidad = String(c.numeros.length);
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
    const destino = prueba ? destinoPrueba : (multiCorreo(c) ? c.correos.join(', ') : c.correos[0]);
    const token = crypto.randomBytes(24).toString('hex');
    const { rows: [envio] } = await pool.query(
        `INSERT INTO rifa_oficial_envios (lote_id, clave, tipo, canal, destino, numeros, anuladas, es_prueba, estado, token, actor)
         VALUES ($1, $2, $3, 'correo', $4, $5, $6, $7, 'enviando', $8, $9) RETURNING id`,
        [loteId || null, c.clave, tipo, destino || '', c.numeros, c.anuladas, prueba, token, actor]
    );
    try {
        if (!String(destino || '').split(',').every((d) => correoValido(d))) throw new Error(`Correo inválido: ${destino}`);
        const { rows: imgs } = await pool.query(
            'SELECT numero, imagen, pdf FROM rifa_boletas_oficiales WHERE numero = ANY($1::int[]) ORDER BY numero', [c.numeros] // las anuladas no se envían
        );
        const adjuntos = imgs.flatMap((b) => {
            // Las oficiales generadas en vivo no guardan el PDF (disco): se arma desde el JPG.
            let pdf = b.pdf;
            if (!pdf) { try { pdf = pdfDeJpeg(b.imagen); } catch { pdf = null; } }
            return [
                { filename: `boleta_oficial_${n3(b.numero)}.jpg`, content: b.imagen, contentType: 'image/jpeg' },
                ...(pdf ? [{ filename: `boleta_oficial_${n3(b.numero)}.pdf`, content: pdf, contentType: 'application/pdf' }] : []),
            ];
        });
        if (adjuntos.length === 0) throw new Error('Sin boletas para adjuntar');
        const enviarFn = tipo === 'nuevas' ? enviarCorreoBoletasNuevas : enviarCorreoBoletaOficial;
        const info = await enviarFn({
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
    if (tipo === 'oficial' || tipo === 'nuevas') {
        // El normal (y el de boletas nuevas) necesita también el flow de confirmación, y la prueba debe haber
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

// ── Permisos ─────────────────────────────────────────────────────────────────
// Operador (clave X-Oficial-Operador): acceso total, sin pasos extra.
// ── Recordatorio de confirmación (máximo dos por cliente, en dos rondas) ────
// Para quien recibió sus boletas oficiales y no ha respondido si sus datos están bien:
//  A) WhatsApp, vio sus boletas hace 3–22 h (ventana de 24 h abierta): se le reenvía
//     la pregunta de confirmación (flow_ns_oficial_confirmar). No usa plantilla.
//  B) WhatsApp, no tocó ningún botón (o la ventana ya cerró) y pasaron 24 h: plantilla
//     de utilidad de recordatorio (flow_ns_oficial_recordatorio).
//  C) Solo correo, 48 h sin respuesta: correo de recordatorio con los mismos botones.
// No se le recuerda a quien ya respondió (ok/error/duda), canceló, tiene boletas
// retenidas o ya recibió el recordatorio de esa ronda. Ronda 2: solo para quien
// recibió el primero hace al menos RIFA_REC_R2_H horas (36) y sigue sin responder.
// Salen en TANDAS aprobadas, con el
// interruptor activo, con prueba previa de cada caso y solo en horario de oficina.
const CASOS_REC = new Set(['A', 'B', 'C']);
const HORAS_REC = () => ({
    aMin: Number(process.env.RIFA_REC_A_MIN_H || 3), aMax: Number(process.env.RIFA_REC_A_MAX_H || 22),
    b: Number(process.env.RIFA_REC_B_H || 24), c: Number(process.env.RIFA_REC_C_H || 48),
    r2: Number(process.env.RIFA_REC_R2_H || 36),
});
const RONDAS_REC = new Set([1, 2]);
const leerRonda = (v) => (v === undefined || v === null || v === '' ? 1 : Number(v));

function enHorarioOficina(fecha = new Date()) {
    if (process.env.RIFA_REC_SIN_HORARIO === '1') return true;
    const h = Number(new Intl.DateTimeFormat('en-US', { timeZone: 'America/Bogota', hour: 'numeric', hourCycle: 'h23' }).format(fecha));
    return h >= 8 && h < 19;
}

async function estadoRecordatorios(claves, { tandaId, ronda = 1 } = {}) {
    const lista = await clientes(claves);
    const { rows: envios } = await pool.query(
        `SELECT DISTINCT ON (clave, canal) id, clave, canal, destino, subscriber_id, enviado_en, imagenes_en, respondido_en, token
           FROM rifa_oficial_envios WHERE NOT es_prueba AND estado = 'enviado' ORDER BY clave, canal, enviado_en DESC`
    );
    const porClave = new Map();
    for (const e of envios) {
        if (!porClave.has(e.clave)) porClave.set(e.clave, {});
        porClave.get(e.clave)[e.canal] = e;
    }
    const { rows: resp } = await pool.query(
        `SELECT numero FROM rifa_boletas_oficiales WHERE respuesta IN ('ok', 'error', 'duda')`
    );
    const respondidas = new Set(resp.map((r) => r.numero));
    const { rows: recs } = await pool.query(
        `SELECT clave, COUNT(*)::int AS n, MAX(COALESCE(enviado_en, creado_en)) AS ultimo
           FROM rifa_oficial_recordatorios WHERE NOT es_prueba AND estado IN ('enviando', 'enviado') GROUP BY clave`
    );
    const recordados = new Map(recs.map((r) => [r.clave, r]));
    const { rows: tandas } = await pool.query(
        `SELECT DISTINCT UNNEST(claves) AS clave FROM rifa_oficial_tandas_rec WHERE estado IN ('aprobada', 'enviando') AND id <> $1`,
        [tandaId || 0]
    );
    const enTanda = new Set(tandas.map((r) => r.clave));
    const H = HORAS_REC();
    const ahora = Date.now();
    const horas = (t) => (ahora - new Date(t).getTime()) / 3600000;
    return lista.map((c) => {
        const e = porClave.get(c.clave) || {};
        const base = { clave: c.clave, nombre: c.nombre, numeros: c.numeros, sedes: c.sedes, envio_wa: e.whatsapp || null, envio_correo: e.correo || null, cliente: c };
        if (!e.whatsapp && !e.correo) return { ...base, caso: null, motivo: 'no se le han enviado las boletas' };
        if (c.cancelado) return { ...base, caso: null, motivo: 'canceló la suscripción' };
        if (c.retenidas.length) return { ...base, caso: null, motivo: 'tiene boletas retenidas' };
        if (c.numeros.some((n) => respondidas.has(n))) return { ...base, caso: null, motivo: 'ya respondió' };
        const rec = recordados.get(c.clave);
        if (ronda === 1 && rec) return { ...base, caso: null, motivo: 'ya recibió su recordatorio' };
        if (ronda === 2) {
            if (!rec) return { ...base, caso: null, motivo: 'todavía no ha recibido el primer recordatorio' };
            if (rec.n >= 2) return { ...base, caso: null, motivo: 'ya recibió sus dos recordatorios' };
            if (horas(rec.ultimo) < H.r2) return { ...base, caso: null, motivo: `el primer recordatorio fue hace menos de ${H.r2} h` };
        }
        if (enTanda.has(c.clave)) return { ...base, caso: null, motivo: 'ya está en una tanda de recordatorios' };
        if (e.whatsapp) {
            const w = e.whatsapp;
            const ultima = [w.imagenes_en, w.respondido_en].filter(Boolean).map((t) => new Date(t).getTime()).sort((a, b) => b - a)[0];
            if (ultima) {
                const h = (ahora - ultima) / 3600000;
                if (h >= H.aMin && h < H.aMax) return { ...base, caso: 'A' };
                if (h >= H.b && horas(w.enviado_en) >= H.b) return { ...base, caso: 'B' };
                return { ...base, caso: null, motivo: 'todavía no toca (esperando)' };
            }
            if (horas(w.enviado_en) >= H.b) return { ...base, caso: 'B' };
            return { ...base, caso: null, motivo: 'todavía no toca (esperando)' };
        }
        if (horas(e.correo.enviado_en) >= H.c) return { ...base, caso: 'C' };
        return { ...base, caso: null, motivo: 'todavía no toca (esperando)' };
    });
}

// Envía un recordatorio (real o de prueba). x = elemento de estadoRecordatorios.
async function enviarRecordatorio(x, caso, { prueba, actor, tandaId, correoPrueba, ronda = 1 }) {
    const canal = caso === 'C' ? 'correo' : 'whatsapp';
    let destino = '';
    if (canal === 'whatsapp') destino = prueba ? NUMERO_COPIA_CONTROL : x.envio_wa.destino;
    else destino = prueba ? String(correoPrueba || '') : x.envio_correo.destino;
    const { rows: [rec] } = await pool.query(
        `INSERT INTO rifa_oficial_recordatorios (tanda_id, clave, caso, canal, destino, envio_id, es_prueba, estado, actor, ronda)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'enviando', $8, $9) RETURNING id`,
        [tandaId || null, x.clave, caso, canal, destino, (canal === 'whatsapp' ? x.envio_wa?.id : x.envio_correo?.id) || null, prueba, actor, ronda]
    );
    try {
        if (caso === 'A' || caso === 'B') {
            const sub = prueba ? SUBSCRIBER_ID_COPIA_CONTROL : x.envio_wa.subscriber_id;
            if (!sub) throw new Error('El envío no tiene subscriber_id');
            if (!prueba) {
                const cancelado = await suscripcionCancelada(sub);
                if (cancelado) {
                    await pool.query(`UPDATE rifa_oficial_recordatorios SET estado = 'cancelado', detalle = $2 WHERE id = $1`, [rec.id, cancelado]);
                    return { estado: 'cancelado', detalle: cancelado };
                }
            }
            const flow = await config(caso === 'A' ? 'flow_ns_oficial_confirmar' : 'flow_ns_oficial_recordatorio');
            if (!flow) throw new Error(`Falta configurar ${caso === 'A' ? 'flow_ns_oficial_confirmar' : 'flow_ns_oficial_recordatorio'}`);
            if (caso === 'B') {
                const campos = await asegurarCampos();
                const valores = { rifa_nombre: nombreSaludo(x.nombre), rifa_boletas: unir(x.numeros.map(n3)) };
                for (const [nombre, valor] of Object.entries(valores)) {
                    const campo = campos.find((f) => f.name === nombre);
                    const r = await manychatRequest('/fb/subscriber/setCustomField', { subscriber_id: sub, field_id: campo.id, field_value: valor });
                    if (r?.status !== 'success') throw new Error(`setCustomField ${nombre}: ${JSON.stringify(r)}`);
                }
            }
            const r = await manychatRequest('/fb/sending/sendFlow', { subscriber_id: sub, flow_ns: flow.valor });
            if (r?.status !== 'success') throw new Error(`sendFlow: ${JSON.stringify(r).slice(0, 300)}`);
        } else {
            if (!correoValido(destino)) throw new Error(`Correo inválido: ${destino}`);
            let token = x.envio_correo?.token;
            if (prueba) {
                const { rows: [p] } = await pool.query(
                    `SELECT token FROM rifa_oficial_envios WHERE es_prueba AND canal = 'correo' AND token IS NOT NULL ORDER BY id DESC LIMIT 1`
                );
                token = p?.token;
            }
            if (!token) throw new Error('No hay un correo anterior con enlaces de confirmación');
            const info = await enviarCorreoRecordatorioOficial({
                destinatario: destino, esPrueba: prueba, nombre: nombreSaludo(x.nombre), boletas: unir(x.numeros.map(n3)),
                linkOk: `${BACKEND()}/api/rifa/oficial/correo/${token}?r=ok`,
                linkError: `${BACKEND()}/api/rifa/oficial/correo/${token}?r=error`,
            });
            if (!(info.accepted || []).length) throw new Error(`El servidor de correo no aceptó el destinatario: ${JSON.stringify(info.rejected)}`);
        }
        await pool.query(`UPDATE rifa_oficial_recordatorios SET estado = 'enviado', enviado_en = NOW() WHERE id = $1`, [rec.id]);
        if (!prueba) {
            await pool.query(`INSERT INTO rifa_eventos (numero, accion, detalle, actor) SELECT unnest($1::int[]), 'oficial_recordatorio', $2, $3`,
                [x.numeros, `Recordatorio${ronda === 2 ? ' 2' : ''} caso ${caso} por ${canal}${tandaId ? ` · tanda ${tandaId}` : ''}`, actor]);
        }
        return { estado: 'enviado' };
    } catch (err) {
        const msg = `${err.code || ''} ${err.message}`.trim().slice(0, 400);
        await pool.query(`UPDATE rifa_oficial_recordatorios SET estado = 'fallido', detalle = $2 WHERE id = $1`, [rec.id, msg]);
        return { estado: 'fallido', detalle: msg };
    }
}

// Prueba válida de un caso: enviada al número/correo de control después del
// último cambio del flow que usa (B: plantilla de recordatorio; A: confirmación).
async function pruebaRecValidada(caso) {
    const clave = caso === 'A' ? 'flow_ns_oficial_confirmar' : caso === 'B' ? 'flow_ns_oficial_recordatorio' : null;
    let desde = new Date(0);
    if (clave) {
        const f = await config(clave);
        if (!f) return false;
        desde = f.actualizado_en;
    }
    const { rows } = await pool.query(
        `SELECT 1 FROM rifa_oficial_recordatorios WHERE es_prueba AND caso = $1 AND estado = 'enviado' AND creado_en > $2 LIMIT 1`, [caso, desde]
    );
    return rows.length > 0;
}

// Panel /revisionboletas (rifaAuth: sesión con 2FA ya activo):
//  - Cualquier cuenta (ADMIN o RIFA): ver todo, detener un lote, pausar el
//    interruptor, marcar respuestas como atendidas.
//  - Solo ADMIN: pruebas, enviar (avanzar) y retener boletas.
//  - Solo ADMIN + código 2FA del momento: aprobar un lote, reanudar un lote
//    detenido, activar el interruptor y cambiar los flows.
const pasa = (req, res, next) => next();

function soloAdmin(req, res, next) {
    if (req.admin?.role !== 'ADMIN') {
        return res.status(403).json({ success: false, error: 'Solo una cuenta de administrador puede hacer esto.' });
    }
    return next();
}

// Un código 2FA solo sirve una vez por cuenta (evita reutilizarlo si alguien lo ve).
const codigosUsados = new Map();
async function con2fa(req, res, next) {
    const codigo = String(req.body?.codigo_2fa || '').replace(/\s/g, '');
    if (!/^[0-9]{6}$/.test(codigo)) {
        return res.status(401).json({ success: false, requiere_codigo: true, error: 'Escribe el código de verificación (2FA) de 6 dígitos.' });
    }
    const { rows } = await pool.query('SELECT totp_secret FROM admin_usuarios WHERE id = $1 AND activo = TRUE AND totp_enabled', [req.admin.id]);
    const valido = rows[0]?.totp_secret
        && speakeasy.totp.verify({ secret: rows[0].totp_secret, encoding: 'base32', token: codigo, window: 1 });
    const clave = `${req.admin.id}:${codigo}`;
    if (!valido || codigosUsados.has(clave)) {
        registrarAlerta('RIFA_SECRETO_INVALIDO', { ip: obtenerIp(req), descripcion: `Código 2FA inválido en envío oficial (${req.admin.usuario})` });
        return res.status(401).json({ success: false, requiere_codigo: true, error: 'Código 2FA inválido o ya usado. Espera el siguiente código.' });
    }
    codigosUsados.set(clave, Date.now());
    for (const [k, t] of codigosUsados) if (Date.now() - t > 5 * 60 * 1000) codigosUsados.delete(k);
    return next();
}

// Encadena middlewares dentro de uno solo (para permisos que dependen del cuerpo).
const cadena = (...mws) => (req, res, next) => {
    let i = 0;
    const sig = (err) => {
        if (err) return next(err);
        const mw = mws[i++];
        if (!mw) return next();
        return Promise.resolve(mw(req, res, sig)).catch(next);
    };
    return sig();
};

// Envuelve los handlers: un error de BD responde 500 en vez de tumbar el proceso.
const capturar = (fn) => async (req, res, next) => {
    try { return await fn(req, res, next); } catch (err) {
        console.error(`[rifa-oficial] ${req.method} ${req.originalUrl}:`, err.message);
        if (!res.headersSent) res.status(500).json({ success: false, error: 'Error interno' });
    }
};

async function clavesOcupadas() {
    const { rows } = await pool.query(
        `SELECT DISTINCT UNNEST(claves) AS clave FROM rifa_oficial_lotes WHERE estado IN ('aprobado', 'enviando', 'detenido')`
    );
    return new Set(rows.map((r) => r.clave));
}

// Mismas reglas para la propuesta automática y para crear el lote.
// En 'nuevas', c es la vista paraTipo() y dup el resultado de verificarDuplicados().
function problemasLote(c, tipo, canales, ocupadas, dup) {
    const p = problemasCliente(c, tipo, canales);
    if (ocupadas.has(c.clave)) p.push('ya está en otro lote activo');
    if (tipo === 'nuevas') {
        // Las nuevas son, por definición, las que no han salido por ningún canal: aquí
        // sí entra quien ya recibió otras boletas. Se agrega la triple verificación.
        if (dup) p.push(...dupDe(c, dup).problemas);
        return p;
    }
    // Quien ya recibió sus boletas por cualquier canal no entra en otro lote
    // (evita, por ejemplo, un segundo correo a quien solo tiene correo).
    if (!c.wa_pendiente) p.push('ya se le envió por WhatsApp');
    else if (!c.correo_pendiente) p.push('ya se le envió por correo');
    return p;
}

// Corte horario de las boletas de un cliente (el más reciente; null = sin corte).
const corteCliente = (c) => (c.info_nuevas || []).map((i) => i.corte).filter(Boolean).sort().slice(-1)[0] || null;

// Propuesta EN VIVO de boletas nuevas, agrupada por corte horario (rifa_boletas.corte).
// Solo entran las boletas de cortes ya cerrados; nada se envía sin un lote aprobado.
async function propuestaNuevas({ cantidad, ocupadas }) {
    const ahora = new Date();
    const vistas = (await clientes()).map((c) => paraTipo(c, 'nuevas', { ahora })).filter((c) => (c.nuevas || []).length);
    const dup = await verificarDuplicados(vistas.flatMap((c) => c.numeros));
    const excluidos = {};
    const aptos = [];
    let enCorteAbierto = 0;
    for (const c of vistas) {
        enCorteAbierto += c.en_corte_abierto;
        const p = problemasLote(c, 'nuevas', CANALES_LOTE, ocupadas, dup);
        if (p.length) {
            for (const m of p) { const k = m.replace(/:.*$/, ''); excluidos[k] = (excluidos[k] || 0) + 1; }
            continue;
        }
        aptos.push(c);
    }
    aptos.sort((a, b) => String(corteCliente(a) || '').localeCompare(String(corteCliente(b) || '')) || a.numeros[0] - b.numeros[0]);
    const elegidos = aptos.slice(0, cantidad).map((c) => {
        const cc = canalesCliente(c);
        const d = dupDe(c, dup);
        const avisos = [...d.avisos];
        for (const i of c.info_nuevas) if (i.pago_pendiente) avisos.push(`boleta ${n3(i.numero)}: factura ${i.sede} ${i.factura} sin pagar en Alegra (saldo ${pesos(i.pago_pendiente)})`);
        return {
            clave: c.clave, nombre: c.nombre, sedes: c.sedes, facturas: c.facturas, numeros: c.numeros, corte: corteCliente(c),
            cliente_repetido: c.ya_recibidas.length > 0, ya_recibidas: c.ya_recibidas,
            celular: (c.celulares || [])[0] || null, correo: (c.correos || [])[0] || null,
            canales_cliente: cc, aviso_canal: avisoCanal(cc), avisos,
        };
    });
    const cortes = new Map();
    for (const c of elegidos) {
        const k = c.corte ? new Date(c.corte).toISOString() : 'sin corte';
        const g = cortes.get(k) || { corte: c.corte ? k : null, clientes: 0, boletas: 0 };
        g.clientes += 1; g.boletas += c.numeros.length;
        cortes.set(k, g);
    }
    return {
        success: true, tipo: 'nuevas', canales: CANALES_LOTE, ahora: ahora.toISOString(), en_horario: enHorarioOficina(),
        disponibles: aptos.length, clientes: elegidos, cortes: [...cortes.values()], excluidos,
        boletas_en_corte_abierto: enCorteAbierto,
        solo_whatsapp: elegidos.filter((c) => c.canales_cliente.length === 1 && c.canales_cliente[0] === 'whatsapp').length,
        solo_correo: elegidos.filter((c) => c.canales_cliente.length === 1 && c.canales_cliente[0] === 'correo').length,
        repetidos: elegidos.filter((c) => c.cliente_repetido).length,
    };
}

// Rutas de operación del envío oficial. Se montan dos veces: para el operador
// (clave) y para el panel /revisionboletas (sesión + permisos).
function montarOperacion(r, { esPanel }) {
    const admin = esPanel ? soloAdmin : pasa;
    const admin2fa = esPanel ? cadena(soloAdmin, con2fa) : pasa;

    // GET /resumen — estado general, configuración, lotes y avance por sede
    r.get('/resumen', capturar(async (req, res) => {
        const { rows: [carga] } = await pool.query(
            `SELECT COUNT(*)::int AS boletas, COUNT(*) FILTER (WHERE anulada)::int AS anuladas,
                    COUNT(*) FILTER (WHERE pdf IS NOT NULL)::int AS con_pdf FROM rifa_boletas_oficiales`
        );
        const { rows: wa } = await pool.query('SELECT wa_estado AS estado, COUNT(*)::int AS boletas FROM rifa_boletas_oficiales GROUP BY 1');
        const { rows: co } = await pool.query('SELECT correo_estado AS estado, COUNT(*)::int AS boletas FROM rifa_boletas_oficiales GROUP BY 1');
        const { rows: resp } = await pool.query(
            'SELECT respuesta, COUNT(*)::int AS boletas FROM rifa_boletas_oficiales WHERE respuesta IS NOT NULL GROUP BY 1'
        );
        const { rows: porSede } = await pool.query(
            `SELECT rb.sede,
                    COUNT(*) FILTER (WHERE NOT o.anulada)::int AS validas,
                    COUNT(*) FILTER (WHERE NOT o.anulada AND (o.wa_estado = 'enviado' OR o.correo_estado = 'enviado'))::int AS enviadas,
                    COUNT(*) FILTER (WHERE NOT o.anulada AND o.respuesta IN ('ok', 'entendido'))::int AS confirmadas,
                    COUNT(*) FILTER (WHERE NOT o.anulada AND o.respuesta IN ('error', 'duda'))::int AS con_problema,
                    COUNT(*) FILTER (WHERE NOT o.anulada AND o.wa_estado <> 'enviado' AND o.correo_estado <> 'enviado')::int AS pendientes,
                    COUNT(*) FILTER (WHERE o.anulada)::int AS anuladas
             FROM rifa_boletas_oficiales o JOIN rifa_boletas rb ON rb.numero = o.numero
             GROUP BY rb.sede ORDER BY rb.sede`
        );
        const { rows: lotes } = await pool.query(
            `SELECT l.id, l.tipo, l.canales, l.estado, l.motivo, l.aprobado_por, l.creado_en, l.actualizado_en, CARDINALITY(l.claves) AS clientes,
                    COUNT(DISTINCT e.clave) FILTER (WHERE e.estado <> 'enviando')::int AS procesados,
                    COUNT(e.id) FILTER (WHERE e.estado = 'enviado')::int AS enviados,
                    COUNT(e.id) FILTER (WHERE e.estado = 'fallido')::int AS fallidos,
                    COUNT(e.id) FILTER (WHERE e.estado = 'cancelado')::int AS cancelados,
                    COUNT(e.id) FILTER (WHERE e.estado = 'omitido')::int AS omitidos,
                    COUNT(e.id) FILTER (WHERE e.respuesta IN ('ok', 'entendido'))::int AS confirmados,
                    COUNT(e.id) FILTER (WHERE e.respuesta IN ('error', 'duda'))::int AS con_problema
             FROM rifa_oficial_lotes l LEFT JOIN rifa_oficial_envios e ON e.lote_id = l.id AND NOT e.es_prueba
             GROUP BY l.id ORDER BY l.id`
        );
        const { rows: pruebas } = await pool.query(
            `SELECT id, tipo, canal, destino, estado, detalle, enviado_en, imagenes_en, respuesta, respondido_en, creado_en
             FROM rifa_oficial_envios WHERE es_prueba ORDER BY creado_en DESC LIMIT 20`
        );
        const { rows: [aten] } = await pool.query(
            `SELECT COUNT(*) FILTER (WHERE atendido_en IS NULL)::int AS por_atender, COUNT(*)::int AS total
             FROM rifa_oficial_envios WHERE NOT es_prueba AND respuesta IN ('error', 'duda')`
        );
        const { rows: [ret] } = await pool.query('SELECT COUNT(*)::int AS boletas FROM rifa_oficial_retenidas');
        const pruebasOk = {};
        for (const tipo of TIPOS) for (const canal of CANALES) pruebasOk[`${tipo}_${canal}`] = await pruebaValidada(tipo, canal);
        const faltanOficial = await contarSinOficial().catch(() => null);
        return res.json({
            success: true,
            interruptor: (await config('oficial_envio'))?.valor || 'pausado',
            flow_ns_oficial: (await config('flow_ns_oficial'))?.valor || null,
            flow_ns_oficial_ajuste: (await config('flow_ns_oficial_ajuste'))?.valor || null,
            flow_ns_oficial_nuevas: (await config('flow_ns_oficial_nuevas'))?.valor || null,
            flow_ns_oficial_confirmar: (await config('flow_ns_oficial_confirmar'))?.valor || null,
            flow_ns_oficial_recordatorio: (await config('flow_ns_oficial_recordatorio'))?.valor || null,
            carga, whatsapp: wa, correo: co, respuestas: resp, por_sede: porSede, lotes, pruebas, pruebas_ok: pruebasOk,
            por_atender: aten.por_atender, respuestas_problema: aten.total, retenidas: ret.boletas,
            faltan_oficial: faltanOficial, en_horario: enHorarioOficina(),
        });
    }));

    // POST /config — body: { flow_ns_oficial?, flow_ns_oficial_ajuste?, flow_ns_oficial_nuevas?, flow_ns_oficial_confirmar?, interruptor?: 'activo'|'pausado', codigo_2fa? }
    // Pausar lo puede hacer cualquier cuenta; activar o cambiar flows exige ADMIN + 2FA.
    const soloPausa = (b) => Object.keys(b || {}).filter((k) => k !== 'codigo_2fa').every((k) => k === 'interruptor') && b?.interruptor === 'pausado';
    r.post('/config', (req, res, next) => (soloPausa(req.body) ? next() : admin2fa(req, res, next)), capturar(async (req, res) => {
        const b = req.body || {};
        for (const k of ['flow_ns_oficial', 'flow_ns_oficial_ajuste', 'flow_ns_oficial_nuevas', 'flow_ns_oficial_confirmar', 'flow_ns_oficial_recordatorio']) {
            if (b[k] === undefined) continue;
            if (!/^content[0-9_]+$/.test(String(b[k]))) return res.status(400).json({ success: false, error: `${k} inválido` });
            await guardarConfig(k, String(b[k]));
        }
        if (b.interruptor !== undefined) {
            if (!['activo', 'pausado'].includes(b.interruptor)) return res.status(400).json({ success: false, error: 'interruptor inválido' });
            await guardarConfig('oficial_envio', b.interruptor);
            await pool.query(`INSERT INTO rifa_eventos (numero, accion, detalle, actor) VALUES (NULL, 'oficial_interruptor', $1, $2)`,
                [`Interruptor del envío oficial: ${b.interruptor}`, req.actor]).catch(() => {});
        }
        return res.json({ success: true });
    }));

    // GET /clientes?tipo=oficial — lista con el resultado del filtro 1 (para armar lotes)
    r.get('/clientes', capturar(async (req, res) => {
        const tipo = TIPOS.has(req.query.tipo) ? req.query.tipo : 'oficial';
        const canales = CANALES_LOTE;
        const lista = (await clientes()).map((c0) => {
            const c = paraTipo(c0, tipo);
            return {
                clave: c.clave, nombre: c.nombre, celulares: c.celulares, correos: c.correos, numeros: c.numeros, anuladas: c.anuladas,
                facturas: c.facturas, sedes: c.sedes, wa_pendiente: c.wa_pendiente, correo_pendiente: c.correo_pendiente,
                cancelado: c.cancelado, retenidas: c.retenidas, problemas: problemasCliente(c, tipo, canales),
                canales_cliente: canalesCliente(c), ...(tipo === 'nuevas' ? { ya_recibidas: c.ya_recibidas, en_corte_abierto: c.en_corte_abierto } : {}),
            };
        });
        return res.json({ success: true, tipo, clientes: lista });
    }));

    // GET /propuesta?tipo=oficial&cantidad=50&canales=whatsapp,correo
    // Los siguientes clientes que pueden ir en un lote (en orden de boleta), y
    // cuántos quedaron fuera por cada motivo.
    // Los lotes siempre van por WhatsApp + correo: el parámetro canales ya no cambia nada.
    // Cada cliente trae canales_cliente / aviso_canal (si solo puede recibir por uno).
    // tipo=nuevas: propuesta EN VIVO agrupada por corte horario (ver más abajo).
    r.get('/propuesta', capturar(async (req, res) => {
        const tipo = TIPOS.has(req.query.tipo) ? req.query.tipo : 'oficial';
        const canales = CANALES_LOTE;
        const cantidad = Math.min(Math.max(Number(req.query.cantidad) || 50, 1), 60);
        const ocupadas = await clavesOcupadas();
        if (tipo === 'nuevas') return res.json(await propuestaNuevas({ cantidad, ocupadas }));
        const excluidos = {};
        const aptos = [];
        for (const c of await clientes()) {
            const p = problemasLote(c, tipo, canales, ocupadas);
            if (p.length) { for (const m of p) excluidos[m.replace(/:.*$/, '')] = (excluidos[m.replace(/:.*$/, '')] || 0) + 1; continue; }
            aptos.push(c);
        }
        aptos.sort((a, b) => a.numeros[0] - b.numeros[0]);
        const elegidos = aptos.slice(0, cantidad).map((c) => ({
            clave: c.clave, nombre: c.nombre, sedes: c.sedes, facturas: c.facturas, numeros: c.numeros, anuladas: c.anuladas,
            celular: (c.celulares || [])[0] || null, correo: (c.correos || [])[0] || null,
            canales_cliente: canalesCliente(c), aviso_canal: avisoCanal(canalesCliente(c)),
        }));
        return res.json({
            success: true, tipo, canales, disponibles: aptos.length, clientes: elegidos, excluidos,
            solo_whatsapp: elegidos.filter((c) => c.canales_cliente.length === 1 && c.canales_cliente[0] === 'whatsapp').length,
            solo_correo: elegidos.filter((c) => c.canales_cliente.length === 1 && c.canales_cliente[0] === 'correo').length,
        });
    }));

    // POST /prueba — body: { tipo, clave, canal: 'whatsapp'|'correo', correo_prueba? }
    // Envía el mensaje de ese cliente al número de control (o al correo de prueba)
    // sin marcar nada como enviado.
    r.post('/prueba', admin, capturar(async (req, res) => {
        const { tipo = 'oficial', clave, canal = 'whatsapp', correo_prueba: correoPrueba } = req.body || {};
        if (!TIPOS.has(tipo) || !CANALES.has(canal)) return res.status(400).json({ success: false, error: 'tipo o canal inválido' });
        const [c0] = await clientes([String(clave || '')]);
        if (!c0) return res.status(404).json({ success: false, error: 'Cliente no encontrado' });
        // Prueba de 'nuevas': con las boletas nuevas del cliente; si no tiene, con las suyas
        // (solo es para ver el mensaje en el número/correo de control; no marca nada).
        let c = paraTipo(c0, tipo);
        if (tipo === 'nuevas' && !c.numeros.length) c = { ...c, numeros: c0.numeros };
        const cc = await conTokens(c);
        const r2 = canal === 'whatsapp'
            ? await enviarWhatsApp(cc, { tipo, prueba: true, actor: req.actor })
            : await enviarCorreo(cc, { tipo, prueba: true, actor: req.actor, destinoPrueba: String(correoPrueba || '') });
        return res.json({ success: r2.estado === 'enviado', resultado: r2, destino: canal === 'whatsapp' ? 'número de control' : correoPrueba });
    }));

    // POST /correo/reenviar — body: { clave, correo_anterior?, correo_nuevo?, motivo?, dry_run = true, prueba?, correo_prueba? }
    // Reenvía por correo las boletas YA ENVIADAS de un cliente (p. ej. su correo rebotó).
    //  - Con correo_nuevo distinto: corrige el correo en sus boletas (solo las filas que
    //    tenían correo_anterior, que debe ser uno de sus correos actuales) y deja el cambio
    //    en rifa_eventos. Sin correo_nuevo (o igual): reintenta al mismo correo.
    //  - Solo las boletas que ya salieron por algún canal (las pendientes van en su lote).
    //  - prueba: envía el correo de ese cliente al correo de prueba y no cambia nada.
    //  - dry_run (por defecto): solo muestra lo que haría.
    r.post('/correo/reenviar', admin, capturar(async (req, res) => {
        const b = req.body || {};
        const dryRun = b.dry_run !== false;
        const prueba = b.prueba === true;
        const [c] = await clientes([String(b.clave || '')]);
        if (!c) return res.status(404).json({ success: false, error: 'Cliente no encontrado' });
        const actuales = c.correos || [];
        const norm = (x) => String(x || '').trim().toLowerCase();
        const anterior = norm(b.correo_anterior) || (actuales.length === 1 ? actuales[0] : '');
        const nuevo = norm(b.correo_nuevo) || anterior;
        const pendientes = new Set((c.pendientes_info || []).map((i) => i.numero));
        const numeros = c.numeros.filter((n) => !pendientes.has(n));
        const problemas = [];
        if (c.cancelado) problemas.push('canceló la suscripción (no se le envía nada)');
        for (const x of c.retenidas || []) problemas.push(`boleta ${n3(x.numero)} retenida: ${x.motivo}`);
        if (!c.ya_recibio || !numeros.length) problemas.push('no tiene boletas enviadas para reenviar (las pendientes van en su lote)');
        // Sin correo registrado, anterior = '' y el correo nuevo se pone en las filas vacías.
        if (!anterior && actuales.length) problemas.push(`tiene ${actuales.length} correos: indica correo_anterior`);
        else if (anterior && !actuales.includes(anterior)) problemas.push(`correo_anterior (${anterior}) no es uno de sus correos actuales (${actuales.join(', ')})`);
        if (!correoValido(nuevo)) problemas.push(`correo nuevo inválido: ${nuevo}`);
        if (prueba && !correoValido(norm(b.correo_prueba))) problemas.push('falta correo_prueba válido');
        const cambia = !!nuevo && nuevo !== anterior;
        const plan = { clave: c.clave, nombre: c.nombre, numeros, correo_anterior: anterior, correo_nuevo: nuevo, cambia_correo: cambia, prueba };
        if (problemas.length) return res.status(422).json({ success: false, ...plan, problemas });
        if (dryRun) return res.json({ success: true, dry_run: true, ...plan });
        if (cambia && !prueba) {
            const { rows: filas } = await pool.query(
                `UPDATE rifa_boletas SET correo = $3 WHERE numero = ANY($1::int[]) AND LOWER(TRIM(COALESCE(correo, ''))) = $2 RETURNING numero`,
                [[...c.numeros, ...c.anuladas, ...pendientes], anterior, nuevo]
            );
            await pool.query(`INSERT INTO rifa_eventos (numero, accion, detalle, actor) SELECT unnest($1::int[]), 'oficial_correo_corregido', $2, $3`,
                [filas.map((f) => f.numero), `Correo corregido: ${anterior} → ${nuevo}${b.motivo ? ` (${String(b.motivo).slice(0, 120)})` : ''}`, req.actor]);
        }
        const cc = await conTokens({ ...c, numeros, anuladas: [], correos: [nuevo] });
        const r2 = await enviarCorreo(cc, { tipo: 'oficial', prueba, actor: req.actor, destinoPrueba: norm(b.correo_prueba) });
        if (!prueba && r2.estado === 'enviado') {
            await pool.query(`INSERT INTO rifa_eventos (numero, accion, detalle, actor) SELECT unnest($1::int[]), 'oficial_correo_reenviado', $2, $3`,
                [numeros, `Correo reenviado a ${nuevo}`, req.actor]);
        }
        return res.json({ success: r2.estado === 'enviado', ...plan, resultado: r2 });
    }));

    // POST /lotes — body: { tipo, claves: [...], canales: ['whatsapp','correo'], dry_run, confirmacion?, codigo_2fa? }
    // Crea un lote aprobado con una lista cerrada de clientes. Rechaza el lote entero
    // si algún cliente no pasa el filtro 1 o ya está en otro lote activo.
    // En el panel, aprobar (dry_run=false) exige ADMIN + 2FA y escribir el número de clientes.
    // Regla del concurso: canales debe ser exactamente ['whatsapp', 'correo'] (si no se
    // envía, se asume ese). Cualquier otra combinación se rechaza (400).
    // tipo 'nuevas': el lote fija sus boletas (las nuevas de cortes cerrados al aprobarlo).
    r.post('/lotes', (req, res, next) => (req.body?.dry_run === false ? admin2fa(req, res, next) : next()), capturar(async (req, res) => {
        const { tipo = 'oficial', claves = [], canales = CANALES_LOTE, dry_run: dryRun = true } = req.body || {};
        if (!TIPOS.has(tipo) || !Array.isArray(claves) || !claves.length || claves.length > 60) {
            return res.status(400).json({ success: false, error: 'Lote inválido (tipo y de 1 a 60 claves)' });
        }
        if (!canalesCompletos(canales)) {
            return res.status(400).json({ success: false, error: 'Los lotes del sorteo van siempre por WhatsApp y correo (canales: whatsapp y correo).' });
        }
        const unicas = [...new Set(claves.map(String))];
        if (esPanel && dryRun === false && String(req.body?.confirmacion || '').trim() !== String(unicas.length)) {
            return res.status(400).json({ success: false, error: `Para aprobar escribe el número de clientes del lote (${unicas.length}).` });
        }
        const lista = (await clientes(unicas)).map((c) => paraTipo(c, tipo));
        const ocupadas = await clavesOcupadas();
        const dup = tipo === 'nuevas' ? await verificarDuplicados(lista.flatMap((c) => c.numeros)) : null;
        const revision = unicas.map((k) => {
            const c = lista.find((x) => x.clave === k);
            if (!c) return { clave: k, problemas: ['no existe o no tiene boletas oficiales cargadas'] };
            const cc = canalesCliente(c);
            return {
                clave: k, nombre: c.nombre, numeros: c.numeros, anuladas: c.anuladas, problemas: problemasLote(c, tipo, canales, ocupadas, dup),
                canales_cliente: cc, aviso_canal: avisoCanal(cc), ...(dup ? { avisos: dupDe(c, dup).avisos, ya_recibidas: c.ya_recibidas } : {}),
            };
        });
        const conProblemas = revision.filter((x) => x.problemas.length);
        if (conProblemas.length || dryRun) {
            return res.status(conProblemas.length ? 422 : 200).json({
                success: !conProblemas.length, dry_run: !!dryRun, clientes: unicas.length, encontrados: lista.length, revision,
            });
        }
        const numerosLote = tipo === 'nuevas' ? revision.flatMap((x) => x.numeros).sort((a, b) => a - b) : null;
        const { rows: [lote] } = await pool.query(
            `INSERT INTO rifa_oficial_lotes (tipo, claves, canales, aprobado_por, numeros) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
            [tipo, unicas, CANALES_LOTE, req.actor, numerosLote]
        );
        return res.json({ success: true, lote_id: lote.id, clientes: unicas.length, revision });
    }));

    // GET /lotes/:id — detalle por cliente (nombre, boletas, envíos y respuestas)
    r.get('/lotes/:id', capturar(async (req, res) => {
        const { rows: [lote] } = await pool.query('SELECT * FROM rifa_oficial_lotes WHERE id = $1', [Number(req.params.id)]);
        if (!lote) return res.status(404).json({ success: false });
        const { rows: envios } = await pool.query(
            `SELECT id, clave, canal, destino, numeros, anuladas, estado, detalle, enviado_en, imagenes_en, respuesta, respondido_en,
                    atendido_en, atendido_por, atendido_nota
             FROM rifa_oficial_envios WHERE lote_id = $1 AND NOT es_prueba ORDER BY id`, [lote.id]
        );
        // Lote 'nuevas': solo las boletas que el lote fijó al aprobarse (enviadas o no).
        const permitidas = lote.numeros ? new Set(lote.numeros) : null;
        const datos = (await clientes(lote.claves)).map((c) => (permitidas ? { ...c, numeros: c.numeros.filter((n) => permitidas.has(n)), anuladas: [] } : c));
        const { rows: huellas } = await pool.query(
            'SELECT numero, sha256 FROM rifa_boletas_oficiales WHERE numero = ANY($1::int[])',
            [datos.flatMap((c) => [...c.numeros, ...c.anuladas])]
        );
        const sha = Object.fromEntries(huellas.map((h) => [h.numero, h.sha256]));
        const detalle = lote.claves.map((k) => {
            const c = datos.find((x) => x.clave === k);
            return {
                clave: k, nombre: c?.nombre || '(sin datos)', sedes: c?.sedes || [], facturas: c?.facturas || [],
                numeros: c?.numeros || [], anuladas: c?.anuladas || [], celular: (c?.celulares || [])[0] || null,
                correo: (c?.correos || [])[0] || null, envios: envios.filter((e) => e.clave === k),
            };
        });
        const { claves, ...sinClaves } = lote;
        return res.json({ success: true, lote: sinClaves, clientes: detalle, envios, sha256: sha });
    }));

    r.post('/lotes/:id/detener', capturar(async (req, res) => {
        const motivo = String(req.body?.motivo || '').trim().slice(0, 200);
        if (esPanel && !motivo) return res.status(400).json({ success: false, error: 'Escribe el motivo para detener el lote.' });
        const { rowCount } = await pool.query(
            `UPDATE rifa_oficial_lotes SET estado = 'detenido', motivo = $2, actualizado_en = NOW() WHERE id = $1 AND estado NOT IN ('terminado', 'detenido')`,
            [Number(req.params.id), `Detenido por ${req.actor}: ${motivo}`]
        );
        return res.json({ success: rowCount === 1, ...(rowCount ? {} : { error: 'El lote ya estaba detenido o terminado.' }) });
    }));

    // Reanudar un lote detenido (después de revisar el motivo con el responsable).
    r.post('/lotes/:id/reanudar', admin2fa, capturar(async (req, res) => {
        const { rowCount } = await pool.query(
            `UPDATE rifa_oficial_lotes SET estado = 'enviando', motivo = $2, actualizado_en = NOW() WHERE id = $1 AND estado = 'detenido'`,
            [Number(req.params.id), `Reanudado por ${req.actor}`]
        );
        return res.json({ success: rowCount === 1 });
    }));

    // POST /lotes/:id/avanzar — body: { cantidad } (máx. 10). Envía a los siguientes
    // clientes del lote que aún no tienen envío. Se llama repetidamente.
    r.post('/lotes/:id/avanzar', admin, capturar(async (req, res) => {
        if ((await config('oficial_envio'))?.valor !== 'activo') {
            return res.status(409).json({ success: false, error: 'El envío oficial está en pausa (interruptor).' });
        }
        const cantidad = Math.min(Math.max(Number(req.body?.cantidad) || 5, 1), MAX_POR_LLAMADA);
        const r2 = await conBloqueo(BLOQUEOS.ENVIO_OFICIAL, async () => {
            const { rows: [lote] } = await pool.query('SELECT * FROM rifa_oficial_lotes WHERE id = $1', [Number(req.params.id)]);
            if (!lote) return { error: 'Lote no existe', status: 404 };
            if (!['aprobado', 'enviando'].includes(lote.estado)) return { error: `Lote ${lote.estado}${lote.motivo ? `: ${lote.motivo}` : ''}`, status: 409 };
            if (lote.tipo === 'nuevas' && !enHorarioOficina()) {
                return { error: 'Las boletas nuevas solo salen entre 8:00 a. m. y 7:00 p. m. (hora de Colombia).', status: 409 };
            }
            const permitidas = lote.numeros ? new Set(lote.numeros) : null;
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
                // Si alguien detuvo el lote mientras se enviaba esta tanda, no seguir.
                const { rows: [vivo] } = await pool.query('SELECT estado FROM rifa_oficial_lotes WHERE id = $1', [lote.id]);
                if (!['aprobado', 'enviando'].includes(vivo.estado)) break;
                const [cBase] = await clientes([k]);
                const c0 = paraTipo(cBase, lote.tipo, { permitidas });
                const problemas = c0 ? problemasCliente(c0, lote.tipo, lote.canales) : ['ya no existe'];
                // 'nuevas': la triple verificación de duplicados se repite justo antes de enviar.
                if (c0 && lote.tipo === 'nuevas') problemas.push(...dupDe(c0, await verificarDuplicados(c0.numeros)).problemas);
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
                if (lote.canales.includes('correo') && correoOk(c) && c.correo_pendiente) {
                    canalesCliente.push(await enviarCorreo(c, { tipo: lote.tipo, prueba: false, actor: req.actor, loteId: lote.id }));
                }
                resultados.push({ clave: k, nombre: c.nombre, numeros: c.numeros, canales: canalesCliente });
                // Si ya se llegó al límite de fallos, no seguir con el resto de la tanda.
                const { rows: [f] } = await pool.query(
                    `SELECT COUNT(*) FILTER (WHERE estado = 'fallido')::int AS n FROM rifa_oficial_envios WHERE lote_id = $1 AND NOT es_prueba`, [lote.id]
                );
                if (f.n >= limiteFallos(lote.claves.length)) break;
                await new Promise((ok) => setTimeout(ok, PAUSA_ENTRE_CLIENTES));
            }
            const { rows: hechos2 } = await pool.query('SELECT DISTINCT clave FROM rifa_oficial_envios WHERE lote_id = $1 AND NOT es_prueba', [lote.id]);
            const hechosAhora = new Set(hechos2.map((h) => h.clave));
            // Parada automática: fallos ≥ MAX_FALLOS_PCT % de los clientes del lote (mínimo 1).
            const { rows: [st] } = await pool.query(
                `SELECT COUNT(*) FILTER (WHERE estado = 'fallido')::int AS fallidos FROM rifa_oficial_envios WHERE lote_id = $1 AND NOT es_prueba`, [lote.id]
            );
            const limite = limiteFallos(lote.claves.length);
            const { rows: [actual] } = await pool.query('SELECT estado FROM rifa_oficial_lotes WHERE id = $1', [lote.id]);
            let estado = actual.estado;
            if (st.fallidos >= limite && estado !== 'detenido') {
                estado = 'detenido';
                await pool.query(`UPDATE rifa_oficial_lotes SET estado = 'detenido', motivo = $2, actualizado_en = NOW() WHERE id = $1`,
                    [lote.id, `Parada automática: ${st.fallidos} envíos fallidos (límite ${limite})`]);
            } else if (estado === 'enviando' && lote.claves.every((k) => hechosAhora.has(k))) {
                estado = 'terminado';
                await pool.query(`UPDATE rifa_oficial_lotes SET estado = 'terminado', actualizado_en = NOW() WHERE id = $1 AND estado = 'enviando'`, [lote.id]);
            }
            return { resultados, estado_lote: estado, pendientes: lote.claves.filter((k) => !hechosAhora.has(k)).length };
        });
        if (r2.ocupado) return res.status(409).json({ success: false, error: 'Ya hay un envío oficial en curso.' });
        if (r2.valor.error) return res.status(r2.valor.status).json({ success: false, error: r2.valor.error });
        return res.json({ success: true, ...r2.valor });
    }));

    // POST /oficiales/completar — body: { dry_run = true, limite (máx. 50), numeros? }
    // Genera la boleta oficial de las boletas vigentes que aún no la tienen (las que
    // fallaron al crearse o las anteriores a la generación automática). Idempotente:
    // nunca reemplaza una oficial existente. No envía nada.
    r.post('/oficiales/completar', admin, capturar(async (req, res) => {
        const { dry_run: dryRun = true, limite, numeros } = req.body || {};
        if (numeros !== undefined && (!Array.isArray(numeros) || !numeros.every((n) => Number.isInteger(Number(n)) && Number(n) > 0))) {
            return res.status(400).json({ success: false, error: 'numeros inválidos' });
        }
        if (dryRun !== false) {
            const lista = await boletasSinOficial({ numeros: numeros ? numeros.map(Number) : null, limite: 200 });
            return res.json({ success: true, dry_run: true, faltan: await contarSinOficial(), muestra: lista.map((b) => ({ numero: b.numero, sede: b.sede, factura: b.factura, nombre: b.nombre })) });
        }
        const r3 = await completarOficialesFaltantes({ numeros, limite, actor: req.actor });
        return res.json({ success: !r3.fallidas.length && !r3.detenido, dry_run: false, ...r3 });
    }));

    // GET /boletas/:numero/imagen — imagen oficial (para revisar en el panel)
    r.get('/boletas/:numero/imagen', capturar(async (req, res) => {
        const { rows } = await pool.query('SELECT imagen, sha256 FROM rifa_boletas_oficiales WHERE numero = $1', [Number(req.params.numero)]);
        if (!rows.length) return res.status(404).json({ success: false });
        res.set('Content-Type', 'image/jpeg');
        res.set('Cache-Control', 'private, no-store');
        res.set('X-Sha256', rows[0].sha256);
        return res.send(rows[0].imagen);
    }));

    // GET /por-atender — clientes que respondieron "Hay un error" o "Tengo dudas"
    r.get('/por-atender', capturar(async (req, res) => {
        const { rows } = await pool.query(
            `SELECT id, lote_id, clave, canal, numeros, anuladas, respuesta, respondido_en, atendido_en, atendido_por, atendido_nota
             FROM rifa_oficial_envios WHERE NOT es_prueba AND respuesta IN ('error', 'duda')
             ORDER BY (atendido_en IS NULL) DESC, respondido_en DESC`
        );
        const datos = await clientes([...new Set(rows.map((x) => x.clave))]);
        return res.json({
            success: true,
            respuestas: rows.map((x) => {
                const c = datos.find((d) => d.clave === x.clave);
                return {
                    ...x, nombre: c?.nombre || '(sin datos)', sedes: c?.sedes || [], facturas: c?.facturas || [],
                    celular: (c?.celulares || [])[0] || null, correo: (c?.correos || [])[0] || null,
                };
            }),
        });
    }));

    // POST /envios/:id/atendido — body: { nota } (qué se hizo con el cliente)
    r.post('/envios/:id/atendido', capturar(async (req, res) => {
        const nota = String(req.body?.nota || '').trim().slice(0, 500);
        if (!nota) return res.status(400).json({ success: false, error: 'Escribe qué se hizo con el cliente.' });
        const { rows } = await pool.query(
            `UPDATE rifa_oficial_envios SET atendido_en = NOW(), atendido_por = $2, atendido_nota = $3
             WHERE id = $1 AND NOT es_prueba AND respuesta IN ('error', 'duda') RETURNING numeros, anuladas`,
            [Number(req.params.id), req.actor, nota]
        );
        if (!rows.length) return res.status(404).json({ success: false, error: 'Respuesta no encontrada' });
        await pool.query(`INSERT INTO rifa_eventos (numero, accion, detalle, actor) SELECT unnest($1::int[]), 'oficial_atendido', $2, $3`,
            [[...rows[0].numeros, ...(rows[0].anuladas || [])], nota, req.actor]);
        return res.json({ success: true });
    }));

    // Boletas retenidas: no se envían hasta que se aclaren (p. ej. factura en revisión).
    r.get('/retenciones', capturar(async (req, res) => {
        const { rows } = await pool.query(
            `SELECT t.numero, t.motivo, t.actor, t.creado_en, rb.nombre, rb.cedula, rb.sede, rb.factura
             FROM rifa_oficial_retenidas t LEFT JOIN rifa_boletas rb ON rb.numero = t.numero ORDER BY t.numero`
        );
        return res.json({ success: true, retenidas: rows });
    }));

    // POST /retenciones — body: { numero, motivo } para retener; { numero, quitar: true } para liberar
    r.post('/retenciones', admin, capturar(async (req, res) => {
        const numero = Number(req.body?.numero);
        if (!Number.isInteger(numero) || numero < 1) return res.status(400).json({ success: false, error: 'Número de boleta inválido' });
        if (req.body?.quitar === true) {
            const { rowCount } = await pool.query('DELETE FROM rifa_oficial_retenidas WHERE numero = $1', [numero]);
            if (rowCount) await pool.query(`INSERT INTO rifa_eventos (numero, accion, detalle, actor) VALUES ($1, 'oficial_liberada', 'Retención quitada', $2)`, [numero, req.actor]);
            return res.json({ success: rowCount === 1 });
        }
        const motivo = String(req.body?.motivo || '').trim().slice(0, 300);
        if (!motivo) return res.status(400).json({ success: false, error: 'Escribe el motivo de la retención.' });
        const { rows: existe } = await pool.query('SELECT 1 FROM rifa_boletas_oficiales WHERE numero = $1', [numero]);
        if (!existe.length) return res.status(404).json({ success: false, error: 'Esa boleta no tiene versión oficial cargada.' });
        await pool.query(
            `INSERT INTO rifa_oficial_retenidas (numero, motivo, actor) VALUES ($1, $2, $3)
             ON CONFLICT (numero) DO UPDATE SET motivo = EXCLUDED.motivo, actor = EXCLUDED.actor, creado_en = NOW()`,
            [numero, motivo, req.actor]
        );
        await pool.query(`INSERT INTO rifa_eventos (numero, accion, detalle, actor) VALUES ($1, 'oficial_retenida', $2, $3)`, [numero, motivo, req.actor]);
        return res.json({ success: true });
    }));

    // ── Recordatorios de confirmación ─────────────────────────────────────────
    // GET /recordatorios?caso=A|B|C&cantidad=50&ronda=1|2 — conteos, propuesta, tandas y pruebas.
    r.get('/recordatorios', capturar(async (req, res) => {
        const caso = CASOS_REC.has(req.query.caso) ? req.query.caso : 'A';
        const ronda = leerRonda(req.query.ronda);
        if (!RONDAS_REC.has(ronda)) return res.status(400).json({ success: false, error: 'ronda inválida (1 o 2)' });
        const cantidad = Math.min(Math.max(Number(req.query.cantidad) || 50, 1), 60);
        const todos = await estadoRecordatorios(undefined, { ronda });
        const conteo = { A: 0, B: 0, C: 0 };
        const motivos = {};
        for (const x of todos) {
            if (x.caso) conteo[x.caso] += 1;
            else motivos[x.motivo] = (motivos[x.motivo] || 0) + 1;
        }
        const propuesta = todos.filter((x) => x.caso === caso)
            .sort((a, b) => (a.numeros[0] ?? 1e9) - (b.numeros[0] ?? 1e9)).slice(0, cantidad)
            .map((x) => ({ clave: x.clave, nombre: x.nombre, numeros: x.numeros, sedes: x.sedes,
                destino: caso === 'C' ? x.envio_correo?.destino : x.envio_wa?.destino }));
        const { rows: tandas } = await pool.query(
            `SELECT t.id, t.caso, t.ronda, t.estado, t.motivo, t.aprobado_por, t.creado_en, CARDINALITY(t.claves)::int AS clientes,
                    COUNT(r.id) FILTER (WHERE r.estado = 'enviado')::int AS enviados,
                    COUNT(r.id) FILTER (WHERE r.estado = 'fallido')::int AS fallidos,
                    COUNT(r.id) FILTER (WHERE r.estado IN ('omitido', 'cancelado'))::int AS omitidos
               FROM rifa_oficial_tandas_rec t LEFT JOIN rifa_oficial_recordatorios r ON r.tanda_id = t.id
              GROUP BY t.id ORDER BY t.id DESC LIMIT 50`
        );
        const { rows: [efecto] } = await pool.query(
            `SELECT COUNT(DISTINCT r.clave)::int AS recordados,
                    COUNT(DISTINCT r.clave) FILTER (WHERE EXISTS (
                        SELECT 1 FROM rifa_oficial_envios e WHERE e.clave = r.clave AND NOT e.es_prueba
                          AND e.respuesta IN ('ok', 'error', 'duda') AND e.respondido_en > r.enviado_en))::int AS respondieron_despues
               FROM rifa_oficial_recordatorios r WHERE NOT r.es_prueba AND r.estado = 'enviado'`
        );
        return res.json({
            success: true, caso, ronda, conteo, no_aplica: motivos, propuesta, tandas, efecto, horas: HORAS_REC(),
            en_horario: enHorarioOficina(),
            pruebas_ok: { A: await pruebaRecValidada('A'), B: await pruebaRecValidada('B'), C: await pruebaRecValidada('C') },
            flow_ns_oficial_recordatorio: (await config('flow_ns_oficial_recordatorio'))?.valor || null,
        });
    }));

    // POST /recordatorios/prueba — body: { caso, clave?, correo_prueba? }
    // A y B van al número de control; C al correo de prueba. B usa los datos de "clave".
    r.post('/recordatorios/prueba', admin, capturar(async (req, res) => {
        const { caso, clave, correo_prueba: correoPrueba } = req.body || {};
        if (!CASOS_REC.has(caso)) return res.status(400).json({ success: false, error: 'caso inválido (A, B o C)' });
        let x = { clave: 'prueba', nombre: 'Cliente de prueba', numeros: [1], envio_wa: null, envio_correo: null };
        if (clave) {
            const [c] = await clientes([String(clave)]);
            if (!c) return res.status(404).json({ success: false, error: 'Cliente no encontrado' });
            x = { ...x, clave: c.clave, nombre: c.nombre, numeros: c.numeros };
        }
        const r2 = await enviarRecordatorio(x, caso, { prueba: true, actor: req.actor, correoPrueba });
        return res.json({ success: r2.estado === 'enviado', resultado: r2, destino: caso === 'C' ? correoPrueba : 'número de control' });
    }));

    // POST /recordatorios/tandas — body: { caso, claves, ronda?, dry_run, confirmacion?, codigo_2fa? }
    r.post('/recordatorios/tandas', (req, res, next) => (req.body?.dry_run === false ? admin2fa(req, res, next) : next()), capturar(async (req, res) => {
        const { caso, claves = [], dry_run: dryRun = true } = req.body || {};
        const ronda = leerRonda(req.body?.ronda);
        if (!RONDAS_REC.has(ronda)) return res.status(400).json({ success: false, error: 'ronda inválida (1 o 2)' });
        if (!CASOS_REC.has(caso) || !Array.isArray(claves) || !claves.length || claves.length > 60) {
            return res.status(400).json({ success: false, error: 'Tanda inválida (caso A/B/C y de 1 a 60 clientes)' });
        }
        const unicas = [...new Set(claves.map(String))];
        if (esPanel && dryRun === false && String(req.body?.confirmacion || '').trim() !== String(unicas.length)) {
            return res.status(400).json({ success: false, error: `Para aprobar escribe el número de clientes de la tanda (${unicas.length}).` });
        }
        const estado = new Map((await estadoRecordatorios(unicas, { ronda })).map((x) => [x.clave, x]));
        const revision = unicas.map((k) => {
            const x = estado.get(k);
            if (!x) return { clave: k, problemas: ['no existe'] };
            const p = [];
            if (!x.caso) p.push(x.motivo);
            else if (x.caso !== caso) p.push(`le corresponde el caso ${x.caso}, no el ${caso}`);
            return { clave: k, nombre: x.nombre, numeros: x.numeros, problemas: p };
        });
        const conProblemas = revision.filter((x) => x.problemas.length);
        if (conProblemas.length || dryRun) {
            return res.status(conProblemas.length ? 422 : 200).json({ success: !conProblemas.length, dry_run: !!dryRun, ronda, clientes: unicas.length, revision });
        }
        if (!(await pruebaRecValidada(caso))) {
            return res.status(409).json({ success: false, error: `Falta la prueba del recordatorio caso ${caso} en el número/correo de control.` });
        }
        const { rows: [t] } = await pool.query(
            `INSERT INTO rifa_oficial_tandas_rec (caso, claves, aprobado_por, ronda) VALUES ($1, $2, $3, $4) RETURNING id`, [caso, unicas, req.actor, ronda]
        );
        return res.json({ success: true, tanda_id: t.id, ronda, clientes: unicas.length, revision });
    }));

    // POST /recordatorios/tandas/:id/avanzar — envía hasta 10 (interruptor activo y horario de oficina).
    r.post('/recordatorios/tandas/:id/avanzar', admin, capturar(async (req, res) => {
        if ((await config('oficial_envio'))?.valor !== 'activo') {
            return res.status(409).json({ success: false, error: 'El envío oficial está en pausa (interruptor).' });
        }
        if (!enHorarioOficina()) return res.status(409).json({ success: false, error: 'Los recordatorios solo salen entre 8:00 a. m. y 7:00 p. m.' });
        const cantidad = Math.min(Math.max(Number(req.body?.cantidad) || 5, 1), MAX_POR_LLAMADA);
        const r2 = await conBloqueo(BLOQUEOS.ENVIO_OFICIAL, async () => {
            const { rows: [t] } = await pool.query('SELECT * FROM rifa_oficial_tandas_rec WHERE id = $1', [Number(req.params.id)]);
            if (!t) return { error: 'La tanda no existe', status: 404 };
            if (!['aprobada', 'enviando'].includes(t.estado)) return { error: `Tanda ${t.estado}${t.motivo ? `: ${t.motivo}` : ''}`, status: 409 };
            if (!(await pruebaRecValidada(t.caso))) return { error: `Falta la prueba del recordatorio caso ${t.caso}.`, status: 409 };
            await pool.query(`UPDATE rifa_oficial_tandas_rec SET estado = 'enviando', actualizado_en = NOW() WHERE id = $1`, [t.id]);
            const { rows: hechos } = await pool.query('SELECT DISTINCT clave FROM rifa_oficial_recordatorios WHERE tanda_id = $1', [t.id]);
            const ya = new Set(hechos.map((h) => h.clave));
            const siguientes = t.claves.filter((k) => !ya.has(k)).slice(0, cantidad);
            const ronda = Number(t.ronda) || 1;
            const estado = new Map((await estadoRecordatorios(siguientes, { tandaId: t.id, ronda })).map((x) => [x.clave, x]));
            const resultados = [];
            for (const k of siguientes) {
                const { rows: [viva] } = await pool.query('SELECT estado FROM rifa_oficial_tandas_rec WHERE id = $1', [t.id]);
                if (!['aprobada', 'enviando'].includes(viva.estado)) break;
                // Se vuelve a revisar justo antes: si ya respondió o cambió de caso, no se le envía.
                const x = (await estadoRecordatorios([k], { tandaId: t.id, ronda }))[0] || estado.get(k);
                if (!x || x.caso !== t.caso) {
                    const motivo = !x ? 'ya no existe' : x.caso ? `ahora le corresponde el caso ${x.caso}` : x.motivo;
                    await pool.query(
                        `INSERT INTO rifa_oficial_recordatorios (tanda_id, clave, caso, canal, destino, estado, detalle, actor)
                         VALUES ($1, $2, $3, 'ninguno', '', 'omitido', $4, $5)`, [t.id, k, t.caso, motivo, req.actor]
                    );
                    resultados.push({ clave: k, estado: 'omitido', detalle: motivo });
                    continue;
                }
                const r3 = await enviarRecordatorio(x, t.caso, { prueba: false, actor: req.actor, tandaId: t.id, ronda });
                resultados.push({ clave: k, nombre: x.nombre, ...r3 });
                const { rows: [f] } = await pool.query(
                    `SELECT COUNT(*) FILTER (WHERE estado = 'fallido')::int AS n FROM rifa_oficial_recordatorios WHERE tanda_id = $1`, [t.id]
                );
                if (f.n >= limiteFallos(t.claves.length)) break;
                await new Promise((ok) => setTimeout(ok, PAUSA_ENTRE_CLIENTES));
            }
            const { rows: [st] } = await pool.query(
                `SELECT COUNT(*) FILTER (WHERE estado = 'fallido')::int AS fallidos, COUNT(DISTINCT clave)::int AS hechos
                   FROM rifa_oficial_recordatorios WHERE tanda_id = $1`, [t.id]
            );
            const limite = limiteFallos(t.claves.length);
            const { rows: [actual] } = await pool.query('SELECT estado FROM rifa_oficial_tandas_rec WHERE id = $1', [t.id]);
            let estadoTanda = actual.estado;
            if (st.fallidos >= limite && estadoTanda !== 'detenida') {
                estadoTanda = 'detenida';
                await pool.query(`UPDATE rifa_oficial_tandas_rec SET estado = 'detenida', motivo = $2, actualizado_en = NOW() WHERE id = $1`,
                    [t.id, `Parada automática: ${st.fallidos} recordatorios fallidos (límite ${limite})`]);
            } else if (estadoTanda === 'enviando' && st.hechos >= t.claves.length) {
                estadoTanda = 'terminada';
                await pool.query(`UPDATE rifa_oficial_tandas_rec SET estado = 'terminada', actualizado_en = NOW() WHERE id = $1 AND estado = 'enviando'`, [t.id]);
            }
            return { resultados, estado_tanda: estadoTanda, pendientes: Math.max(0, t.claves.length - st.hechos) };
        });
        if (r2.ocupado) return res.status(409).json({ success: false, error: 'Ya hay un envío oficial en curso.' });
        if (r2.valor.error) return res.status(r2.valor.status).json({ success: false, error: r2.valor.error });
        return res.json({ success: true, ...r2.valor });
    }));

    // POST /recordatorios/tandas/:id/detener — body: { motivo }
    r.post('/recordatorios/tandas/:id/detener', capturar(async (req, res) => {
        const motivo = String(req.body?.motivo || '').trim();
        if (esPanel && !motivo) return res.status(400).json({ success: false, error: 'Escribe el motivo para detener.' });
        const { rowCount } = await pool.query(
            `UPDATE rifa_oficial_tandas_rec SET estado = 'detenida', motivo = $2, actualizado_en = NOW() WHERE id = $1 AND estado IN ('aprobada', 'enviando')`,
            [Number(req.params.id), `${motivo || 'Detenida'} (${req.actor})`]
        );
        return res.json({ success: rowCount === 1, ...(rowCount ? {} : { error: 'La tanda ya estaba detenida o terminada.' }) });
    }));

    // GET /recordatorios/tandas/:id — detalle por cliente
    r.get('/recordatorios/tandas/:id', capturar(async (req, res) => {
        const { rows: [t] } = await pool.query('SELECT * FROM rifa_oficial_tandas_rec WHERE id = $1', [Number(req.params.id)]);
        if (!t) return res.status(404).json({ success: false });
        const { rows: recs } = await pool.query(
            `SELECT clave, caso, canal, destino, estado, detalle, enviado_en FROM rifa_oficial_recordatorios WHERE tanda_id = $1 ORDER BY id`, [t.id]
        );
        const lista = await clientes(t.claves);
        const nombres = new Map(lista.map((c) => [c.clave, c]));
        return res.json({
            success: true, tanda: t,
            clientes: t.claves.map((k) => ({ clave: k, nombre: nombres.get(k)?.nombre, numeros: nombres.get(k)?.numeros || [],
                recordatorio: recs.find((x) => x.clave === k) || null })),
        });
    }));
}

const operador = express.Router();
operador.use(rateLimit({ windowMs: 15 * 60 * 1000, limit: 300, standardHeaders: true, legacyHeaders: false }), verificarOperador);
montarOperacion(operador, { esPanel: false });

// ── Panel /revisionboletas: /api/admin/rifa/oficial ──────────────────────────
const adminRouter = express.Router();
adminRouter.use(rateLimit({ windowMs: 15 * 60 * 1000, limit: 300, standardHeaders: true, legacyHeaders: false }), rifaAuth, (req, res, next) => {
    req.actor = `panel:${String(req.admin.usuario || req.admin.id).slice(0, 40)}`;
    next();
});
montarOperacion(adminRouter, { esPanel: true });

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
        // Va en el mensaje oficial y en el de ajuste ("Entendido" también la dispara).
        if (['ver', 'duda', 'entendido'].includes(respuesta)) {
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

module.exports = { publicRouter, adminRouter };
