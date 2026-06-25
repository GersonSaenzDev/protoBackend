// src/process/dao/absenteeismDao.js
const { applogger } = require('../../utils/logger');
const absenteeism = require('../model/absenteeism');

const norm = (s) => String(s || '').trim().toUpperCase();

// Mes anterior al actual en 'MM/YYYY' (default del periodo de referencia).
const previousMonth = (from = new Date()) => {
    const d = new Date(from);
    d.setDate(1);
    d.setMonth(d.getMonth() - 1);
    const p = (x) => String(x).padStart(2, '0');
    return `${p(d.getMonth() + 1)}/${d.getFullYear()}`;
};

// Dado un 'DD/MM/YYYY HH:MM' o Date, devuelve el mes anterior 'MM/YYYY'.
const previousMonthOf = (dueDate) => {
    if (!dueDate) return previousMonth();
    const s = String(dueDate).trim();
    const m = s.match(/^(\d{2})\/(\d{2})\/(\d{4})/);
    if (m) return previousMonth(new Date(Number(m[3]), Number(m[2]) - 1, Number(m[1])));
    return previousMonth();
};

/**
 * Lista el snapshot de ausentismo, filtrable por mes/nodo.
 * @param {{periodMonth?:string, warehouseCode?:string}} filter
 */
const listAbsenteeismDAO = async (filter = {}) => {
    try {
        const q = {};
        if (filter.periodMonth) q.periodMonth = String(filter.periodMonth).trim();
        if (filter.warehouseCode) q.warehouseCode = norm(filter.warehouseCode);
        const list = await absenteeism.find(q).lean();
        return { ok: true, msg: list };
    } catch (error) {
        if (typeof applogger !== 'undefined') applogger.error(`listAbsenteeismDAO: ${error.message}`, { stack: error.stack });
        return { ok: false, msg: 'ABS-01: Error al listar el ausentismo.' };
    }
};

/**
 * Resuelve la disponibilidad por nodo (factor 0..1) para un set de nodos y un mes.
 * Devuelve tambien el detalle por nodo (para el analisis) y el periodo usado.
 *
 * @param {Array<{warehouseCode:string, warehouseName?:string}>} nodes
 * @param {string} [periodMonth] - 'MM/YYYY'. Si no se pasa, usa el ultimo mes disponible.
 * @returns {Promise<{availability:Object<string,number>, detail:Object, period:string|null}>}
 */
const resolveNodeAvailability = async (nodes = [], periodMonth = null) => {
    // Mes a usar: el pedido si tiene datos; si no (o no se especifica), el mas reciente cargado.
    let period = periodMonth;
    const hasData = period ? await absenteeism.countDocuments({ periodMonth: period }) : 0;
    if (!period || !hasData) {
        const last = await absenteeism.find({}).sort({ periodMonth: -1 }).limit(1).select('periodMonth').lean();
        period = last.length ? last[0].periodMonth : null;
    }
    const availability = {};
    const detail = {};
    if (!period) return { availability, detail, period: null };

    const codes = [...new Set(nodes.map((n) => norm(n.warehouseCode)).filter(Boolean))];
    const rows = await absenteeism.find({ periodMonth: period, warehouseCode: { $in: codes }, status: 'active' }).lean();
    const byCode = {};
    for (const r of rows) byCode[norm(r.warehouseCode)] = r;

    for (const n of nodes) {
        const r = byCode[norm(n.warehouseCode)];
        if (!r) continue;
        availability[n.warehouseCode] = r.availability != null ? r.availability : 1;
        detail[n.warehouseCode] = {
            warehouseCode: r.warehouseCode,
            warehouseName: r.warehouseName,
            availability: r.availability,
            headcount: r.headcount,
            absenceDays: r.absenceDays,
            permissionDays: r.permissionDays,
            lostHours: r.lostHours,
            overtimeHours: r.overtimeHours,
            peopleNotWorkingAvg: r.peopleNotWorkingAvg,
            attendanceRate: r.attendanceRate,
            markingsVsReportedDelta: r.markingsVsReportedDelta,
        };
    }
    return { availability, detail, period };
};

/**
 * Mapa warehouseCode -> availability (0..1) para un mes (o el ultimo cargado).
 * Para uso global (multi-referencia) sin tener que pasar la lista de nodos.
 * @returns {Promise<{availability:Object<string,number>, period:string|null}>}
 */
const getAvailabilityMap = async (periodMonth = null) => {
    let period = periodMonth;
    const hasData = period ? await absenteeism.countDocuments({ periodMonth: period }) : 0;
    if (!period || !hasData) {
        const last = await absenteeism.find({}).sort({ periodMonth: -1 }).limit(1).select('periodMonth').lean();
        period = last.length ? last[0].periodMonth : null;
    }
    const availability = {};
    if (!period) return { availability, period: null };
    const rows = await absenteeism.find({ periodMonth: period, status: 'active' }).select('warehouseCode availability').lean();
    for (const r of rows) availability[norm(r.warehouseCode)] = r.availability != null ? r.availability : 1;
    return { availability, period };
};

/**
 * Resumen para la API/front (lista + totales del mes).
 */
const getAbsenteeismSummaryDAO = async (periodMonth = null) => {
    try {
        let period = periodMonth;
        if (!period) {
            const last = await absenteeism.find({}).sort({ periodMonth: -1 }).limit(1).select('periodMonth').lean();
            period = last.length ? last[0].periodMonth : null;
        }
        if (!period) return { ok: true, msg: { period: null, nodes: [], totals: {} } };

        const nodes = await absenteeism.find({ periodMonth: period }).lean();
        const totals = nodes.reduce((a, d) => ({
            headcount: a.headcount + (d.headcount || 0),
            absenceDays: a.absenceDays + (d.absenceDays || 0),
            permissionDays: a.permissionDays + (d.permissionDays || 0),
            lostHours: a.lostHours + (d.lostHours || 0),
            overtimeHours: a.overtimeHours + (d.overtimeHours || 0),
            peopleNotWorkingAvg: a.peopleNotWorkingAvg + (d.peopleNotWorkingAvg || 0),
        }), { headcount: 0, absenceDays: 0, permissionDays: 0, lostHours: 0, overtimeHours: 0, peopleNotWorkingAvg: 0 });
        return { ok: true, msg: { period, nodes, totals } };
    } catch (error) {
        if (typeof applogger !== 'undefined') applogger.error(`getAbsenteeismSummaryDAO: ${error.message}`, { stack: error.stack });
        return { ok: false, msg: 'ABS-02: Error al resumir el ausentismo.' };
    }
};

module.exports = {
    previousMonth,
    previousMonthOf,
    listAbsenteeismDAO,
    resolveNodeAvailability,
    getAvailabilityMap,
    getAbsenteeismSummaryDAO,
};
