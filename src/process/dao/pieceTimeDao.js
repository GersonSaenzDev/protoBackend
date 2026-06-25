// src/process/dao/pieceTimeDao.js
const { applogger, apploggerInfo } = require('../../utils/logger');
const pieceTime = require('../model/pieceTime');

const norm = (s) => String(s || '').trim().toUpperCase();
const num = (v) => { const n = parseFloat(v); return isNaN(n) ? 0 : n; };

const INVENTORY_TYPES = pieceTime.INVENTORY_TYPES;

// Normaliza el tipo de inventario aceptando tanto el valor crudo (P/R/T) como el ya mapeado.
const resolveInventoryType = (raw) => {
    const v = String(raw || '').trim();
    if (INVENTORY_TYPES.includes(v)) return v;            // ya viene normalizado
    const c = v.charAt(0).toUpperCase();
    if (c === 'P') return 'product';
    if (c === 'R' || c === 'M') return 'rawMaterial';
    if (c === 'T') return 'finishedGood';
    return 'other';
};

// Saneo de una tarea (una operacion del producto).
const sanitizeTask = (t = {}, position) => ({
    position: t.position !== undefined ? Number(t.position) : position,
    taskNumber: num(t.taskNumber),
    taskName: String(t.taskName || '').trim(),
    timeH: num(t.timeH),
    nh: num(t.nh),
    timeM: num(t.timeM),
    piecesPerHour: num(t.piecesPerHour),
    timeType: norm(t.timeType),
    stationCode: String(t.stationCode || '').trim(),
    stationName: String(t.stationName || '').trim(),
    sourceDate: String(t.sourceDate || '').trim(),
});

/**
 * Carga masiva (upsert por productCode) de tiempos de piezas.
 * Cada item: { productCode, productName, inventoryType|rawInventory, inventoryName,
 *              warehouseCode, tasks:[{ taskNumber, taskName, timeH, nh, timeM,
 *              piecesPerHour, timeType, stationCode, stationName, sourceDate }] }
 * @param {Array<object>} items
 * @param {string} dateCreate
 * @returns {Promise<{ok:boolean, msg:string, data?:object}>}
 */
const upsertPieceTimesDAO = async (items, dateCreate) => {
    try {
        if (!Array.isArray(items) || items.length === 0) {
            return { ok: false, msg: 'PT-01: Se requiere un arreglo de tiempos de piezas.' };
        }

        const ops = [];
        for (const it of items) {
            const productCode = String(it.productCode || '').trim();
            if (!productCode) continue;

            const tasks = Array.isArray(it.tasks) ? it.tasks.map(sanitizeTask) : [];
            tasks.sort((a, b) => a.taskNumber - b.taskNumber || a.position - b.position);

            const doc = {
                productCode,
                productName: String(it.productName || '').trim(),
                inventoryType: resolveInventoryType(it.inventoryType || it.rawInventory),
                rawInventory: String(it.rawInventory || it.inventoryType || '').trim(),
                inventoryName: String(it.inventoryName || '').trim(),
                warehouseCode: norm(it.warehouseCode),
                tasks,
                taskCount: tasks.length,
                totalTimeH: +tasks.reduce((s, t) => s + (t.timeH || 0), 0).toFixed(6),
                totalTimeM: +tasks.reduce((s, t) => s + (t.timeM || 0), 0).toFixed(6),
                status: 'active',
                dateUpdate: dateCreate,
            };

            ops.push({
                updateOne: {
                    filter: { productCode },
                    update: { $set: doc, $setOnInsert: { dateCreate } },
                    upsert: true,
                },
            });
        }

        if (ops.length === 0) {
            return { ok: false, msg: 'PT-02: Ningun registro trae productCode valido.' };
        }

        const result = await pieceTime.bulkWrite(ops, { ordered: false });
        if (typeof apploggerInfo !== 'undefined') {
            apploggerInfo.info(`[PT] upsert: ${result.upsertedCount} nuevos, ${result.modifiedCount} actualizados.`);
        }

        return {
            ok: true,
            msg: `Tiempos de piezas cargados: ${result.upsertedCount} nuevos, ${result.modifiedCount} actualizados.`,
            data: { upserted: result.upsertedCount, modified: result.modifiedCount, received: items.length },
        };
    } catch (error) {
        if (typeof applogger !== 'undefined') {
            applogger.error(`upsertPieceTimesDAO: ${error.message}`, { stack: error.stack });
        }
        return { ok: false, msg: 'PT-03: Error al cargar los tiempos de piezas.' };
    }
};

/**
 * Lista tiempos de piezas, opcionalmente filtrados. Por defecto omite el arreglo de
 * tareas (puede ser grande); usar withTasks=true para incluirlas.
 * @param {{warehouseCode?:string, inventoryType?:string, productCode?:string, withTasks?:boolean, limit?:number}} filter
 */
const listPieceTimesDAO = async (filter = {}) => {
    try {
        const q = {};
        if (filter.warehouseCode) q.warehouseCode = norm(filter.warehouseCode);
        if (filter.inventoryType) q.inventoryType = resolveInventoryType(filter.inventoryType);
        if (filter.productCode) q.productCode = String(filter.productCode).trim();

        const projection = filter.withTasks ? {} : { tasks: 0 };
        let query = pieceTime.find(q, projection).lean();
        const limit = Number(filter.limit);
        if (limit > 0) query = query.limit(limit);

        const list = await query;
        return { ok: true, msg: list };
    } catch (error) {
        if (typeof applogger !== 'undefined') {
            applogger.error(`listPieceTimesDAO: ${error.message}`, { stack: error.stack });
        }
        return { ok: false, msg: 'PT-04: Error al listar los tiempos de piezas.' };
    }
};

/**
 * Devuelve el documento completo (con tareas) de un producto.
 * @param {string} productCode
 */
const getPieceTimeDAO = async (productCode) => {
    try {
        const code = String(productCode || '').trim();
        if (!code) return { ok: false, msg: 'PT-05: Se requiere productCode.' };
        const doc = await pieceTime.findOne({ productCode: code }).lean();
        if (!doc) return { ok: false, msg: `PT-06: No existen tiempos para el producto ${code}.` };
        return { ok: true, msg: doc };
    } catch (error) {
        if (typeof applogger !== 'undefined') {
            applogger.error(`getPieceTimeDAO: ${error.message}`, { stack: error.stack });
        }
        return { ok: false, msg: 'PT-07: Error al consultar los tiempos del producto.' };
    }
};

/**
 * Mapa productCode -> { timeH, timeM } a partir de pieceTimes, para los codigos pedidos.
 * Sirve para enriquecer el standardTime del BOM con el tiempo real por operacion.
 * @param {string[]} productCodes
 * @returns {Promise<Object<string,{timeH:number, timeM:number, taskCount:number}>>}
 */
const getTotalTimeMap = async (productCodes = []) => {
    const codes = [...new Set((productCodes || []).map((c) => String(c || '').trim()).filter(Boolean))];
    if (codes.length === 0) return {};
    const rows = await pieceTime.find({ productCode: { $in: codes } })
        .select('productCode totalTimeH totalTimeM taskCount').lean();
    const map = {};
    for (const r of rows) {
        map[r.productCode] = { timeH: r.totalTimeH || 0, timeM: r.totalTimeM || 0, taskCount: r.taskCount || 0 };
    }
    return map;
};

module.exports = {
    upsertPieceTimesDAO,
    listPieceTimesDAO,
    getPieceTimeDAO,
    getTotalTimeMap,
};
