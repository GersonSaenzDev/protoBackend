// src/process/dao/machineDao.js
const { applogger, apploggerInfo } = require('../../utils/logger');
const machine = require('../model/machine');

const norm = (s) => String(s || '').trim().toUpperCase();

/**
 * Carga masiva (upsert por machineCode) de un catalogo de maquinas.
 * @param {Array<object>} machines - registros { machineCode, centerCode, centerName, capacity, ... }
 * @param {string} dateCreate
 * @returns {Promise<{ok:boolean, msg:string, data?:object}>}
 */
const upsertMachinesDAO = async (machines, dateCreate) => {
    try {
        if (!Array.isArray(machines) || machines.length === 0) {
            return { ok: false, msg: 'MAQ-01: Se requiere un arreglo de maquinas.' };
        }

        const ops = [];
        for (const m of machines) {
            const machineCode = String(m.machineCode || '').trim();
            if (!machineCode) continue;
            const doc = {
                locationCode: m.locationCode || '',
                locationName: m.locationName || '',
                centerCode: norm(m.centerCode),
                centerName: m.centerName || '',
                machineCode,
                machineName: m.machineName || '',
                brand: m.brand || '',
                type: m.type || '',
                model: m.model || '',
                capacity: Number(m.capacity) > 0 ? Number(m.capacity) : 1,
                status: m.status === undefined ? true : !!m.status,
                dateUpdate: dateCreate,
            };
            ops.push({
                updateOne: {
                    filter: { machineCode },
                    update: { $set: doc, $setOnInsert: { dateCreate } },
                    upsert: true,
                },
            });
        }

        if (ops.length === 0) {
            return { ok: false, msg: 'MAQ-02: Ningun registro trae machineCode valido.' };
        }

        const result = await machine.bulkWrite(ops, { ordered: false });
        if (typeof apploggerInfo !== 'undefined') {
            apploggerInfo.info(`[MAQ] upsert: ${result.upsertedCount} nuevas, ${result.modifiedCount} actualizadas.`);
        }

        return {
            ok: true,
            msg: `Maquinas cargadas: ${result.upsertedCount} nuevas, ${result.modifiedCount} actualizadas.`,
            data: { upserted: result.upsertedCount, modified: result.modifiedCount, received: machines.length },
        };
    } catch (error) {
        if (typeof applogger !== 'undefined') {
            applogger.error(`upsertMachinesDAO: ${error.message}`, { stack: error.stack });
        }
        return { ok: false, msg: 'MAQ-03: Error al cargar las maquinas.' };
    }
};

/**
 * Lista maquinas, opcionalmente filtradas por centro/estado.
 * @param {{centerCode?:string, status?:boolean}} filter
 */
const listMachinesDAO = async (filter = {}) => {
    try {
        const q = {};
        if (filter.centerCode) q.centerCode = norm(filter.centerCode);
        if (filter.status !== undefined) q.status = !!filter.status;
        const list = await machine.find(q).lean();
        return { ok: true, msg: list };
    } catch (error) {
        if (typeof applogger !== 'undefined') {
            applogger.error(`listMachinesDAO: ${error.message}`, { stack: error.stack });
        }
        return { ok: false, msg: 'MAQ-04: Error al listar maquinas.' };
    }
};

/**
 * Capacidad y disponibilidad por centro a partir de las maquinas operativas
 * (status true y no en mantenimiento). Indexado por centerCode y centerName.
 *   capacity      = suma de capacities
 *   availability  = disponibilidad ponderada por capacidad (0..1)
 * @returns {Promise<{capByCode,capByName,availByCode,availByName}>}
 */
const getMachineCapacityMaps = async () => {
    const rows = await machine.aggregate([
        { $match: { status: true, inMaintenance: { $ne: true } } },
        {
            $group: {
                _id: { code: { $toUpper: '$centerCode' }, name: { $toUpper: '$centerName' } },
                capacity: { $sum: { $ifNull: ['$capacity', 1] } },
                // suma ponderada cap*availability para promediar la disponibilidad del centro
                weighted: { $sum: { $multiply: [{ $ifNull: ['$capacity', 1] }, { $ifNull: ['$availability', 1] }] } },
            },
        },
    ]);

    const capByCode = {}; const capByName = {};
    const availByCode = {}; const availByName = {};
    for (const r of rows) {
        const av = r.capacity > 0 ? r.weighted / r.capacity : 1;
        if (r._id.code) { capByCode[r._id.code] = r.capacity; availByCode[r._id.code] = av; }
        if (r._id.name) { capByName[r._id.name] = r.capacity; availByName[r._id.name] = av; }
    }
    return { capByCode, capByName, availByCode, availByName };
};

/**
 * Resuelve capacidad Y disponibilidad de cada nodo del BOM desde las maquinas.
 * Enlaza por warehouseCode<->centerCode y, si no, por warehouseName<->centerName.
 *
 * @param {Array<{warehouseCode:string, warehouseName:string}>} nodes
 * @returns {Promise<{capacities:Object, availability:Object}>}
 */
const resolveNodeResources = async (nodes = []) => {
    const { capByCode, capByName, availByCode, availByName } = await getMachineCapacityMaps();
    const capacities = {};
    const availability = {};
    for (const n of nodes) {
        const code = norm(n.warehouseCode);
        const name = norm(n.warehouseName);
        const cap = capByCode[code] || capByName[name] || 0;
        if (cap > 0) {
            capacities[n.warehouseCode] = cap;
            availability[n.warehouseCode] = availByCode[code] !== undefined ? availByCode[code]
                : (availByName[name] !== undefined ? availByName[name] : 1);
        }
    }
    return { capacities, availability };
};

/** Compat: solo el mapa de capacidades. */
const resolveCapacitiesForNodes = async (nodes = []) => (await resolveNodeResources(nodes)).capacities;

/**
 * Capacidades por nodo en formato consultable (para el front), usando un set de nodos.
 */
const getNodeCapacitiesDAO = async (nodes = []) => {
    try {
        const capacities = await resolveCapacitiesForNodes(nodes);
        return { ok: true, msg: capacities };
    } catch (error) {
        if (typeof applogger !== 'undefined') {
            applogger.error(`getNodeCapacitiesDAO: ${error.message}`, { stack: error.stack });
        }
        return { ok: false, msg: 'MAQ-05: Error al resolver capacidades por nodo.' };
    }
};

module.exports = {
    upsertMachinesDAO,
    listMachinesDAO,
    getMachineCapacityMaps,
    resolveNodeResources,
    resolveCapacitiesForNodes,
    getNodeCapacitiesDAO,
};
