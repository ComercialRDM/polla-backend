const crypto = require('crypto');
const path = require('path');
const sharp = require('sharp');
const { createCanvas, loadImage, GlobalFonts } = require('@napi-rs/canvas');
const pool = require('../db');
const { registrarEvento: registrarAlerta } = require('./alertaService');

// Boleta OFICIAL del sorteo (nueva fecha 29-ene-2027): misma imagen que el generador
// en Python con el que se emitieron las primeras (reemision/generar_oficiales.py).
// Se dibuja sobre la plantilla Canva de 3072x2048 con las MISMAS coordenadas y se
// reduce a 1536x1024 (Lanczos) en JPEG calidad 90. Arial no existe en Render: se usa
// Liberation Sans, que tiene exactamente las mismas métricas (ver FUENTES-LICENCIAS.txt).

const ASSETS = path.join(__dirname, '..', '..', 'assets', 'rifa');
GlobalFonts.registerFromPath(path.join(ASSETS, 'LiberationSans-Bold.ttf'), 'OficialSansBold');
GlobalFonts.registerFromPath(path.join(ASSETS, 'LiberationSans-Regular.ttf'), 'OficialSans');

const ANCHO = 3072;
const ALTO = 2048;
const SALIDA = { ancho: 1536, alto: 1024, calidad: 90 };
// Página del PDF: la imagen a 150 ppp (igual que PIL con resolution=150).
const PPP_PDF = 150;

// Coordenadas en la plantilla de 3072x2048 (idénticas al generador en Python).
const CAJAS = {
    numero: [2140, 95, 2940, 245],
    nombre: [2060, 396, 2992, 498],
    cedula: [2060, 591, 2992, 688],
    factura: [2060, 783, 2992, 882],
    correo: [2060, 978, 2992, 1076],
};
const TAPA_NUMERO = [2190, 105, 2890, 235]; // rectángulo que tapa el número de la plantilla
const CHECK = { buenavista: [2085, 1262], viva: [2478, 1262], aranjuez: [2720, 1262] };
const DORADO = 'rgb(240,192,80)';
const TINTA = 'rgb(30,30,30)';

let plantilla = null;
async function cargarPlantilla() {
    if (!plantilla) plantilla = await loadImage(path.join(ASSETS, 'oficial_plantilla_3072.png'));
    return plantilla;
}

const digitos = (s) => String(s || '').replace(/\D/g, '');
const formatoNumero = (n) => `N.º ${String(n).padStart(3, '0')}`;
// 1234567 → "1.234.567" (como el generador en Python, a partir de los dígitos).
const formatoCedula = (c) => (digitos(c) ? BigInt(digitos(c)).toString().replace(/\B(?=(\d{3})+(?!\d))/g, '.') : '');

// Texto centrado verticalmente (por la tinta) en la caja; a la izquierda con margen 40
// o centrado. Si no cabe, baja de 2 en 2 puntos (mínimo 20), como en Python.
function caja(ctx, [x0, y0, x1, y1], txt, sz, color, { negrita = true, izq = true } = {}) {
    const familia = negrita ? 'OficialSansBold' : 'OficialSans';
    const fuente = (s) => `${s}px ${familia}`;
    ctx.font = fuente(sz);
    while (sz > 20 && ctx.measureText(txt).width > (x1 - x0 - 80)) {
        sz -= 2;
        ctx.font = fuente(sz);
    }
    const m = ctx.measureText(txt);
    const tintaAlto = m.actualBoundingBoxAscent + m.actualBoundingBoxDescent;
    const tintaAncho = m.actualBoundingBoxLeft + m.actualBoundingBoxRight;
    const x = izq ? x0 + 40 : x0 + (x1 - x0 - tintaAncho) / 2;
    const base = y0 + (y1 - y0 - tintaAlto) / 2 + m.actualBoundingBoxAscent;
    ctx.fillStyle = color;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
    ctx.fillText(txt, x, base);
}

/**
 * Genera la boleta oficial. datos: { numero, sede, factura, nombre, cedula, correo }.
 * Devuelve { jpg, pdf, sha256 } (sha256 del JPG).
 */
async function generarOficial(datos) {
    const numero = Number(datos.numero);
    if (!Number.isInteger(numero) || numero < 1) throw new Error(`Número de boleta inválido: ${datos.numero}`);
    const check = CHECK[String(datos.sede || '').trim().toLowerCase()];
    if (!check) throw new Error(`Sede desconocida para la boleta ${numero}: ${datos.sede}`);

    const canvas = createCanvas(ANCHO, ALTO);
    const ctx = canvas.getContext('2d');
    ctx.drawImage(await cargarPlantilla(), 0, 0, ANCHO, ALTO);

    const [rx0, ry0, rx1, ry1] = TAPA_NUMERO; // en PIL el rectángulo incluye los dos bordes
    ctx.fillStyle = 'rgb(16,13,8)';
    ctx.fillRect(rx0, ry0, rx1 - rx0 + 1, ry1 - ry0 + 1);

    caja(ctx, CAJAS.numero, formatoNumero(numero), 104, DORADO, { izq: false });
    caja(ctx, CAJAS.nombre, String(datos.nombre || '').trim().toUpperCase(), 46, TINTA);
    caja(ctx, CAJAS.cedula, formatoCedula(datos.cedula), 46, TINTA);
    caja(ctx, CAJAS.factura, String(datos.factura || '').trim(), 46, TINTA);
    caja(ctx, CAJAS.correo, String(datos.correo || '').trim(), 44, TINTA, { negrita: false });

    // Chulo rojo de la sede: dos trazos de 12 px (PIL los dibuja sin unión entre ellos).
    const [cx, cy] = check;
    ctx.strokeStyle = 'rgb(200,30,30)';
    ctx.lineWidth = 12;
    ctx.lineCap = 'butt';
    for (const [a, b] of [[[cx + 10, cy + 38], [cx + 30, cy + 62]], [[cx + 30, cy + 62], [cx + 66, cy + 10]]]) {
        ctx.beginPath();
        ctx.moveTo(a[0], a[1]);
        ctx.lineTo(b[0], b[1]);
        ctx.stroke();
    }

    const { data } = ctx.getImageData(0, 0, ANCHO, ALTO);
    const jpg = await sharp(Buffer.from(data.buffer, data.byteOffset, data.byteLength), { raw: { width: ANCHO, height: ALTO, channels: 4 } })
        .removeAlpha()
        .resize(SALIDA.ancho, SALIDA.alto, { kernel: 'lanczos3' })
        .jpeg({ quality: SALIDA.calidad, chromaSubsampling: '4:2:0', mozjpeg: false })
        .toBuffer();
    return { jpg, pdf: pdfDeJpeg(jpg), sha256: crypto.createHash('sha256').update(jpg).digest('hex') };
}

// Ancho, alto y componentes de un JPEG (marcador SOFn).
function dimensionesJpeg(jpg) {
    if (jpg[0] !== 0xff || jpg[1] !== 0xd8) throw new Error('No es un JPEG');
    let i = 2;
    while (i + 9 < jpg.length) {
        if (jpg[i] !== 0xff) { i += 1; continue; }
        const marca = jpg[i + 1];
        if (marca === 0xd8 || marca === 0x01 || (marca >= 0xd0 && marca <= 0xd7)) { i += 2; continue; }
        const largo = jpg.readUInt16BE(i + 2);
        if (marca >= 0xc0 && marca <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marca)) {
            return { alto: jpg.readUInt16BE(i + 5), ancho: jpg.readUInt16BE(i + 7), componentes: jpg[i + 9] };
        }
        i += 2 + largo;
    }
    throw new Error('JPEG sin marcador SOF');
}

/**
 * PDF de una página con el JPEG incrustado tal cual (DCTDecode), sin recomprimir.
 * Página = imagen a 150 ppp (1536x1024 → 737,28 x 491,52 pt).
 */
function pdfDeJpeg(jpg) {
    const { ancho, alto, componentes } = dimensionesJpeg(jpg);
    const color = componentes === 1 ? '/DeviceGray' : componentes === 4 ? '/DeviceCMYK' : '/DeviceRGB';
    const pt = (px) => Number((px * 72 / PPP_PDF).toFixed(2));
    const w = pt(ancho);
    const h = pt(alto);
    const contenido = Buffer.from(`q ${w} 0 0 ${h} 0 0 cm /Im0 Do Q\n`, 'latin1');
    const partes = [];
    const offsets = [];
    let largo = 0;
    const poner = (b) => { const buf = Buffer.isBuffer(b) ? b : Buffer.from(b, 'latin1'); partes.push(buf); largo += buf.length; };
    const objeto = (n, cuerpo) => { offsets[n] = largo; poner(`${n} 0 obj\n`); for (const c of [].concat(cuerpo)) poner(c); poner('\nendobj\n'); };
    poner('%PDF-1.4\n%\xe2\xe3\xcf\xd3\n');
    objeto(1, '<< /Type /Catalog /Pages 2 0 R >>');
    objeto(2, '<< /Type /Pages /Kids [3 0 R] /Count 1 >>');
    objeto(3, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${w} ${h}] /Resources << /XObject << /Im0 4 0 R >> /ProcSet [/PDF /ImageC] >> /Contents 5 0 R >>`);
    objeto(4, [`<< /Type /XObject /Subtype /Image /Width ${ancho} /Height ${alto} /ColorSpace ${color} /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpg.length} >>\nstream\n`, jpg, '\nendstream']);
    objeto(5, [`<< /Length ${contenido.length} >>\nstream\n`, contenido, 'endstream']);
    const xref = largo;
    poner(`xref\n0 6\n0000000000 65535 f \n${[1, 2, 3, 4, 5].map((n) => `${String(offsets[n]).padStart(10, '0')} 00000 n \n`).join('')}`);
    poner(`trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
    return Buffer.concat(partes);
}

// ── Generación automática y "completar faltantes" ────────────────────────────
// Crea la fila de rifa_boletas_oficiales (wa_estado/correo_estado 'pendiente', en_vivo)
// de cada boleta vigente que aún no la tenga. Idempotente: NUNCA reemplaza una oficial que ya
// existe (ON CONFLICT DO NOTHING). Si una falla, se registra y queda para reintento
// (la boleta sigue sin oficial y vuelve a aparecer como faltante).
// El PDF no se guarda en la base (el disco de Render es chico): se arma al vuelo desde
// el JPG cuando se envía el correo (pdfDeJpeg es determinista).
const MAX_POR_CORRIDA = 50;

async function boletasSinOficial({ numeros, limite } = {}) {
    const { rows } = await pool.query(
        `SELECT rb.numero, rb.sede, rb.factura, rb.nombre, rb.cedula, rb.correo
           FROM rifa_boletas rb LEFT JOIN rifa_boletas_oficiales o ON o.numero = rb.numero
          WHERE o.numero IS NULL AND NOT rb.anulada ${numeros ? 'AND rb.numero = ANY($2::int[])' : ''}
          ORDER BY rb.numero LIMIT $1`,
        numeros ? [limite || MAX_POR_CORRIDA, numeros] : [limite || MAX_POR_CORRIDA]
    );
    return rows;
}

async function contarSinOficial() {
    const { rows: [r] } = await pool.query(
        `SELECT COUNT(*)::int AS n FROM rifa_boletas rb LEFT JOIN rifa_boletas_oficiales o ON o.numero = rb.numero
          WHERE o.numero IS NULL AND NOT rb.anulada`
    );
    return r.n;
}

// Tope opcional de tamaño de la base (MB) para no volver a llenar el disco de Render.
async function espacioOk() {
    const tope = Number(process.env.RIFA_OFICIAL_MAX_DB_MB || 0);
    if (!tope) return { ok: true };
    const { rows: [r] } = await pool.query('SELECT (pg_database_size(current_database()) / 1048576)::int AS mb');
    return { ok: r.mb < tope, mb: r.mb, tope };
}

/**
 * Genera las oficiales que falten. opciones: { numeros?, limite? (máx. 50), actor }.
 * Devuelve { generadas: [n], fallidas: [{ numero, error }], omitidas: [n], faltan }.
 */
async function completarOficialesFaltantes({ numeros, limite, actor = 'sistema' } = {}) {
    const tope = Math.min(Math.max(Number(limite) || MAX_POR_CORRIDA, 1), MAX_POR_CORRIDA);
    const lista = await boletasSinOficial({ numeros: numeros ? numeros.map(Number) : null, limite: tope });
    const res = { generadas: [], fallidas: [], omitidas: [], detenido: null };
    for (const b of lista) {
        const esp = await espacioOk();
        if (!esp.ok) {
            res.detenido = `La base pesa ${esp.mb} MB (tope ${esp.tope} MB): no se generan más oficiales.`;
            registrarAlerta('RIFA_OFICIAL_GENERACION', { descripcion: res.detenido });
            break;
        }
        try {
            const { jpg, sha256 } = await generarOficial(b);
            const { rowCount } = await pool.query(
                `INSERT INTO rifa_boletas_oficiales (numero, imagen, pdf, sha256, token_publico, en_vivo)
                 SELECT $1::int, $2::bytea, NULL, $3::char(64), $4::char(48), TRUE
                  WHERE EXISTS (SELECT 1 FROM rifa_boletas WHERE numero = $1::int AND NOT anulada)
                 ON CONFLICT (numero) DO NOTHING`,
                [b.numero, jpg, sha256, crypto.randomBytes(24).toString('hex')]
            );
            if (!rowCount) { res.omitidas.push(b.numero); continue; }
            await pool.query(`INSERT INTO rifa_eventos (numero, accion, detalle, actor) VALUES ($1, 'oficial_generada', $2, $3)`,
                [b.numero, `Boleta oficial generada automáticamente (sha256 ${sha256.slice(0, 12)}…)`, actor]);
            res.generadas.push(b.numero);
        } catch (err) {
            const msg = String(err.message).slice(0, 300);
            console.error(`[rifa-oficial] No se pudo generar la oficial ${b.numero}:`, msg);
            res.fallidas.push({ numero: b.numero, error: msg });
            await pool.query(`INSERT INTO rifa_eventos (numero, accion, detalle, actor) VALUES ($1, 'oficial_generacion_fallida', $2, $3)`,
                [b.numero, `${msg} (queda para reintento)`, actor]).catch(() => {});
            registrarAlerta('RIFA_OFICIAL_GENERACION', { descripcion: `No se pudo generar la boleta oficial ${b.numero}: ${msg}` });
        }
    }
    res.faltan = await contarSinOficial().catch(() => null);
    return res;
}

module.exports = {
    generarOficial, pdfDeJpeg, dimensionesJpeg, completarOficialesFaltantes, contarSinOficial, boletasSinOficial,
    formatoNumero, formatoCedula, MAX_POR_CORRIDA,
};
