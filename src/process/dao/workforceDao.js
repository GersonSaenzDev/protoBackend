// src/process/dao/workforceDao.js
const { applogger, apploggerInfo } = require('../../utils/logger');
const workforce = require('../model/workforce');

const norm = (s) => String(s || '').trim().toUpperCase();

/**
 * Carga/actualiza (upsert por warehouseCode) un snapshot de mano de obra por nodo.
 * Pensado para overrides manuales desde la API; el snapshot real lo produce
 * importadorNomina.js leyendo indusel.staffs.
 * @param {Array<object>} items - { warehouseCode, warehouseName?, headcount, ... }
 * @param {string} dateCreate
 */
const upsertWorkforceDAO = async (items, dateCreate) => {
    try {
        if (!Array.isArray(items) || items.length === 0) {
            return { ok: false, msg: 'WF-01: Se requiere un arreglo de capacidad de mano de obra.' };
        }
        const ops = [];
        for (const it of items) {
            const warehouseCode = norm(it.warehouseCode);
            if (!warehouseCode) continue;
            const doc = {
                warehouseCode,
                warehouseName: it.warehouseName || '',
                area: it.area || 'PRODUCCION',
                departments: Array.isArray(it.departments) ? it.departments : [],
                headcount: Number(it.headcount) > 0 ? Number(it.headcount) : 0,
                totalAssigned: Number(it.totalAssigned) > 0 ? Number(it.totalAssigned) : 0,
                byShift: it.byShift && typeof it.byShift === 'object' ? it.byShift : {},
                byPosition: it.byPosition && typeof it.byPosition === 'object' ? it.byPosition : {},
                shared: !!it.shared,
                sharedWith: Array.isArray(it.sharedWith) ? it.sharedWith : [],
                source: it.source || 'manual',
                status: it.status === 'inactive' ? 'inactive' : 'active',
                dateUpdate: dateCreate,
            };
            ops.push({
                updateOne: {
                    filter: { warehouseCode },
                    update: { $set: doc, $setOnInsert: { dateCreate } },
                    upsert: true,
                },
            });
        }
        if (ops.length === 0) {
            return { ok: false, msg: 'WF-02: Ningun registro trae warehouseCode valido.' };
        }
        const result = await workforce.bulkWrite(ops, { ordered: false });
        if (typeof apploggerInfo !== 'undefined') {
            apploggerInfo.info(`[WF] upsert: ${result.upsertedCount} nuevos, ${result.modifiedCount} actualizados.`);
        }
        return {
            ok: true,
            msg: `Mano de obra cargada: ${result.upsertedCount} nuevos, ${result.modifiedCount} actualizados.`,
            data: { upserted: result.upsertedCount, modified: result.modifiedCount, received: items.length },
        };
    } catch (error) {
        if (typeof applogger !== 'undefined') {
            applogger.error(`upsertWorkforceDAO: ${error.message}`, { stack: error.stack });
        }
        return { ok: false, msg: 'WF-03: Error al cargar la mano de obra.' };
    }
};

/**
 * Lista el snapshot de mano de obra, opcionalmente filtrado por nodo/area/estado.
 * @param {{warehouseCode?:string, area?:string, status?:string}} filter
 */
const listWorkforceDAO = async (filter = {}) => {
    try {
        const q = {};
        if (filter.warehouseCode) q.warehouseCode = norm(filter.warehouseCode);
        if (filter.area) q.area = String(filter.area).trim().toUpperCase();
        if (filter.status) q.status = filter.status === 'inactive' ? 'inactive' : 'active';
        const list = await workforce.find(q).lean();
        return { ok: true, msg: list };
    } catch (error) {
        if (typeof applogger !== 'undefined') {
            applogger.error(`listWorkforceDAO: ${error.message}`, { stack: error.stack });
        }
        return { ok: false, msg: 'WF-04: Error al listar la mano de obra.' };
    }
};

/**
 * Mapa headcount por nodo (warehouseCode -> operarios activos). Solo nodos activos
 * con headcount > 0. Es la capacidad de M.O. (operarios en paralelo) por nodo.
 * @returns {Promise<Object<string,number>>}
 */
const getLaborCapacityMap = async () => {
    const rows = await workforce.find({ status: 'active', headcount: { $gt: 0 } })
        .select('warehouseCode headcount').lean();
    const map = {};
    for (const r of rows) map[norm(r.warehouseCode)] = r.headcount;
    return map;
};

/**
 * Resuelve la capacidad de M.O. de un set de nodos del BOM.
 * @param {Array<{warehouseCode:string}>} nodes
 * @returns {Promise<{laborCapacity:Object<string,number>}>}
 */
const resolveNodeLabor = async (nodes = []) => {
    const map = await getLaborCapacityMap();
    const laborCapacity = {};
    for (const n of nodes) {
        const code = norm(n.warehouseCode);
        const head = map[code];
        if (head > 0) laborCapacity[n.warehouseCode] = head;
    }
    return { laborCapacity };
};

/**
 * Capacidad de M.O. por nodo en formato consultable (para el front).
 */
const getNodeLaborDAO = async (nodes = []) => {
    try {
        const { laborCapacity } = await resolveNodeLabor(nodes);
        return { ok: true, msg: laborCapacity };
    } catch (error) {
        if (typeof applogger !== 'undefined') {
            applogger.error(`getNodeLaborDAO: ${error.message}`, { stack: error.stack });
        }
        return { ok: false, msg: 'WF-05: Error al resolver la mano de obra por nodo.' };
    }
};

module.exports = {
    upsertWorkforceDAO,
    listWorkforceDAO,
    getLaborCapacityMap,
    resolveNodeLabor,
    getNodeLaborDAO,
};
