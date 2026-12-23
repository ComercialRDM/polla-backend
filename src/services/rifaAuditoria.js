// Protecciones de integridad del sorteo (auditoría 23-dic-2026).
//
// 1. rifa_eventos y rifa_auditoria son de solo agregar: la base rechaza cualquier
//    UPDATE, DELETE o TRUNCATE sobre ellas.
// 2. rifa_boletas y rifa_boletas_oficiales no se pueden borrar (DELETE/TRUNCATE):
//    una boleta se anula, nunca se elimina.
// 3. Todo INSERT en esas dos tablas, y todo UPDATE que cambie un dato sensible
//    (cliente, factura, imagen, anulación, aprobación), queda en rifa_auditoria
//    con el valor anterior y el nuevo, el usuario de base de datos y la hora.
//    Los cambios de estado de envío (wa/correo/recordatorio) no se registran
//    aquí porque ya quedan en rifa_eventos.
//
// Límite conocido: el dueño de las tablas podría desactivar los triggers con
// ALTER TABLE. verificarAuditoria() comprueba que sigan activos y el reporte
// de integridad lo revisa.

const pool = require('../db');

const TRIGGERS = [
    ['rifa_eventos', 'rifa_eventos_solo_agregar'],
    ['rifa_eventos', 'rifa_eventos_sin_truncate'],
    ['rifa_auditoria', 'rifa_auditoria_solo_agregar'],
    ['rifa_auditoria', 'rifa_auditoria_sin_truncate'],
    ['rifa_boletas', 'rifa_boletas_sin_borrar'],
    ['rifa_boletas', 'rifa_boletas_sin_truncate'],
    ['rifa_boletas', 'rifa_boletas_auditar'],
    ['rifa_boletas_oficiales', 'rifa_oficiales_sin_borrar'],
    ['rifa_boletas_oficiales', 'rifa_oficiales_sin_truncate'],
    ['rifa_boletas_oficiales', 'rifa_oficiales_auditar'],
];

const SQL = `
CREATE TABLE IF NOT EXISTS rifa_auditoria (
    id BIGSERIAL PRIMARY KEY,
    tabla VARCHAR(40) NOT NULL,
    numero INTEGER,
    operacion VARCHAR(10) NOT NULL,
    antes JSONB,
    despues JSONB,
    usuario_db TEXT NOT NULL DEFAULT current_user,
    aplicacion TEXT DEFAULT current_setting('application_name', true),
    creado_en TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS rifa_auditoria_numero ON rifa_auditoria (numero);

CREATE OR REPLACE FUNCTION rifa_bloquear_cambios() RETURNS trigger LANGUAGE plpgsql AS $f$
BEGIN
    RAISE EXCEPTION 'Sorteo: % no permitido en % (registro protegido)', TG_OP, TG_TABLE_NAME
        USING ERRCODE = 'insufficient_privilege';
END $f$;

CREATE OR REPLACE FUNCTION rifa_datos_boleta(b rifa_boletas) RETURNS jsonb LANGUAGE sql IMMUTABLE AS $f$
    SELECT jsonb_build_object(
        'numero', b.numero, 'factura', b.factura, 'boleta_de_factura', b.boleta_de_factura,
        'fecha_factura', b.fecha_factura, 'sede', b.sede, 'nombre', b.nombre, 'cedula', b.cedula,
        'celular', b.celular, 'correo', b.correo, 'imagen_sha256', b.imagen_sha256,
        'token_publico', b.token_publico, 'anulada', b.anulada, 'anulada_motivo', b.anulada_motivo,
        'pago_pendiente', b.pago_pendiente, 'revision_estado', b.revision_estado, 'revisado_por', b.revisado_por)
$f$;

CREATE OR REPLACE FUNCTION rifa_datos_oficial(o rifa_boletas_oficiales) RETURNS jsonb LANGUAGE sql IMMUTABLE AS $f$
    SELECT jsonb_build_object(
        'numero', o.numero, 'sha256', o.sha256, 'token_publico', o.token_publico, 'anulada', o.anulada,
        'ajuste_total', o.ajuste_total, 'ajuste_corresponden', o.ajuste_corresponden)
$f$;

CREATE OR REPLACE FUNCTION rifa_auditar_boleta() RETURNS trigger LANGUAGE plpgsql AS $f$
DECLARE a jsonb; d jsonb;
BEGIN
    IF TG_OP = 'INSERT' THEN
        INSERT INTO rifa_auditoria (tabla, numero, operacion, despues) VALUES (TG_TABLE_NAME, NEW.numero, 'INSERT', rifa_datos_boleta(NEW));
        RETURN NEW;
    END IF;
    a := rifa_datos_boleta(OLD); d := rifa_datos_boleta(NEW);
    IF OLD.imagen IS DISTINCT FROM NEW.imagen THEN d := d || '{"imagen_cambiada": true}'; END IF;
    IF a IS DISTINCT FROM d THEN
        INSERT INTO rifa_auditoria (tabla, numero, operacion, antes, despues) VALUES (TG_TABLE_NAME, NEW.numero, 'UPDATE', a, d);
    END IF;
    RETURN NEW;
END $f$;

CREATE OR REPLACE FUNCTION rifa_auditar_oficial() RETURNS trigger LANGUAGE plpgsql AS $f$
DECLARE a jsonb; d jsonb;
BEGIN
    IF TG_OP = 'INSERT' THEN
        INSERT INTO rifa_auditoria (tabla, numero, operacion, despues) VALUES (TG_TABLE_NAME, NEW.numero, 'INSERT', rifa_datos_oficial(NEW));
        RETURN NEW;
    END IF;
    a := rifa_datos_oficial(OLD); d := rifa_datos_oficial(NEW);
    IF OLD.imagen IS DISTINCT FROM NEW.imagen THEN d := d || '{"imagen_cambiada": true}'; END IF;
    IF OLD.pdf IS DISTINCT FROM NEW.pdf THEN d := d || '{"pdf_cambiado": true}'; END IF;
    IF a IS DISTINCT FROM d THEN
        INSERT INTO rifa_auditoria (tabla, numero, operacion, antes, despues) VALUES (TG_TABLE_NAME, NEW.numero, 'UPDATE', a, d);
    END IF;
    RETURN NEW;
END $f$;

DROP TRIGGER IF EXISTS rifa_eventos_solo_agregar ON rifa_eventos;
CREATE TRIGGER rifa_eventos_solo_agregar BEFORE UPDATE OR DELETE ON rifa_eventos FOR EACH ROW EXECUTE FUNCTION rifa_bloquear_cambios();
DROP TRIGGER IF EXISTS rifa_eventos_sin_truncate ON rifa_eventos;
CREATE TRIGGER rifa_eventos_sin_truncate BEFORE TRUNCATE ON rifa_eventos FOR EACH STATEMENT EXECUTE FUNCTION rifa_bloquear_cambios();

DROP TRIGGER IF EXISTS rifa_auditoria_solo_agregar ON rifa_auditoria;
CREATE TRIGGER rifa_auditoria_solo_agregar BEFORE UPDATE OR DELETE ON rifa_auditoria FOR EACH ROW EXECUTE FUNCTION rifa_bloquear_cambios();
DROP TRIGGER IF EXISTS rifa_auditoria_sin_truncate ON rifa_auditoria;
CREATE TRIGGER rifa_auditoria_sin_truncate BEFORE TRUNCATE ON rifa_auditoria FOR EACH STATEMENT EXECUTE FUNCTION rifa_bloquear_cambios();

DROP TRIGGER IF EXISTS rifa_boletas_sin_borrar ON rifa_boletas;
CREATE TRIGGER rifa_boletas_sin_borrar BEFORE DELETE ON rifa_boletas FOR EACH ROW EXECUTE FUNCTION rifa_bloquear_cambios();
DROP TRIGGER IF EXISTS rifa_boletas_sin_truncate ON rifa_boletas;
CREATE TRIGGER rifa_boletas_sin_truncate BEFORE TRUNCATE ON rifa_boletas FOR EACH STATEMENT EXECUTE FUNCTION rifa_bloquear_cambios();
DROP TRIGGER IF EXISTS rifa_boletas_auditar ON rifa_boletas;
CREATE TRIGGER rifa_boletas_auditar AFTER INSERT OR UPDATE ON rifa_boletas FOR EACH ROW EXECUTE FUNCTION rifa_auditar_boleta();

DROP TRIGGER IF EXISTS rifa_oficiales_sin_borrar ON rifa_boletas_oficiales;
CREATE TRIGGER rifa_oficiales_sin_borrar BEFORE DELETE ON rifa_boletas_oficiales FOR EACH ROW EXECUTE FUNCTION rifa_bloquear_cambios();
DROP TRIGGER IF EXISTS rifa_oficiales_sin_truncate ON rifa_boletas_oficiales;
CREATE TRIGGER rifa_oficiales_sin_truncate BEFORE TRUNCATE ON rifa_boletas_oficiales FOR EACH STATEMENT EXECUTE FUNCTION rifa_bloquear_cambios();
DROP TRIGGER IF EXISTS rifa_oficiales_auditar ON rifa_boletas_oficiales;
CREATE TRIGGER rifa_oficiales_auditar AFTER INSERT OR UPDATE ON rifa_boletas_oficiales FOR EACH ROW EXECUTE FUNCTION rifa_auditar_oficial();
`;

const TABLAS = ['rifa_eventos', 'rifa_boletas', 'rifa_boletas_oficiales'];

// Crea o reinstala las protecciones. Idempotente; corre en una transacción con
// candado para que dos instancias no choquen al arrancar.
async function asegurarAuditoria({ intentos = 10, esperaMs = 3000 } = {}) {
    for (let i = 1; i <= intentos; i++) {
        // Espera también las columnas que agregan las migraciones de los otros módulos.
        const { rows } = await pool.query(
            `SELECT (SELECT count(*)::int FROM pg_tables WHERE tablename = ANY($1)) AS t,
                    (SELECT count(*)::int FROM information_schema.columns WHERE (table_name, column_name) IN
                        (('rifa_boletas','token_publico'),('rifa_boletas','pago_pendiente'),('rifa_boletas','anulada'),
                         ('rifa_boletas','anulada_motivo'),('rifa_boletas_oficiales','ajuste_corresponden'))) AS c`, [TABLAS]);
        if (rows[0].t === TABLAS.length && rows[0].c === 5) break;
        if (i === intentos) throw new Error('Faltan tablas del sorteo; no se instalaron las protecciones');
        await new Promise((r) => setTimeout(r, esperaMs));
    }
    const ya = await verificarAuditoria();
    if (ya.ok) return { instaladas: false, ...ya };
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        await client.query("SELECT pg_advisory_xact_lock(hashtext('rifa_auditoria'))");
        await client.query(SQL);
        await client.query(`INSERT INTO rifa_eventos (accion, detalle, actor) VALUES ('auditoria_protecciones', $1, 'sistema')`,
            [`Protecciones de integridad instaladas (faltaban: ${ya.faltan.join(', ') || 'ninguna'})`]);
        await client.query('COMMIT');
    } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
    } finally {
        client.release();
    }
    return { instaladas: true, ...(await verificarAuditoria()) };
}

// Revisa que los triggers existan y estén activos (tgenabled <> 'D').
async function verificarAuditoria() {
    const { rows } = await pool.query(
        `SELECT c.relname AS tabla, t.tgname AS nombre, t.tgenabled AS estado
         FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
         WHERE NOT t.tgisinternal AND c.relname = ANY($1)`,
        [[...new Set(TRIGGERS.map(([t]) => t))]]
    );
    const activos = new Set(rows.filter((r) => r.estado !== 'D').map((r) => `${r.tabla}.${r.nombre}`));
    const faltan = TRIGGERS.map(([t, n]) => `${t}.${n}`).filter((k) => !activos.has(k));
    return { ok: faltan.length === 0, faltan };
}

module.exports = { asegurarAuditoria, verificarAuditoria, TRIGGERS };
