// src/process/dao/productStructureDao.js
const { applogger, apploggerInfo } = require('../../utils/logger');
const productStructure = require('../model/productStructure');
const { computeCriticalPath, estimateMakespan } = require('../helpers/criticalPath');
const { phaseBackwardSchedule } = require('../helpers/scheduling');
const {
    resolveCalendar,
    parseDateTime,
    formatDateTime,
    getDateTimeCO,
    addWorkingHours,
    subtractWorkingHours,
    workingHoursBetween,
} = require('../../utils/dateTime');
const { resolveNodeResources } = require('./machineDao');

/**
 * Segmenta un EAN-13 en sus partes (convencion Indusel).
 *   countryCode (0-3) | induselCode (3-7) | productCode (7-13, 6 digitos = referencia+color)
 * @param {string} ean
 * @returns {{countryCode:string, induselCode:string, productCode:string}}
 */
const segmentEan = (ean = '') => {
    const e = String(ean).trim();
    return {
        countryCode: e.substring(0, 3),
        induselCode: e.substring(3, 7),
        productCode: e.substring(7, 13),
    };
};

/**
 * Obtiene la estructura (BOM) de un producto por EAN o por codigo interno.
 * Acepta cualquiera de los dos para flexibilidad del frontend.
 *
 * @param {{ean?:string, internalCode?:string}} query
 * @returns {Promise<{ok:boolean, msg:string, data?:object}>}
 */
const getStructureDAO = async ({ ean, internalCode } = {}) => {
    try {
        const filter = {};
        if (ean) filter.ean = String(ean).trim();
        else if (internalCode) filter.internalCode = String(internalCode).trim();
        else {
            return { ok: false, msg: 'PSTRUCT-01: Se requiere ean o internalCode.' };
        }

        const structure = await productStructure.findOne(filter).lean();

        if (!structure) {
            return { ok: false, msg: `PSTRUCT-02: No existe estructura para ${ean || internalCode}.` };
        }

        return { ok: true, msg: 'Estructura encontrada.', data: structure };

    } catch (error) {
        if (typeof applogger !== 'undefined') {
            applogger.error(`getStructureDAO: ${error.message}`, { stack: error.stack });
        }
        return { ok: false, msg: 'PSTRUCT-03: Error al consultar la estructura del producto.' };
    }
};

/**
 * Lista las referencias cargadas (resumen para selector del piloto).
 * @returns {Promise<{ok:boolean, msg:Array}>}
 */
const listStructuresDAO = async () => {
    try {
        const list = await productStructure
            .find({ status: 'active' })
            .select('ean internalCode reference productName sourceFile')
            .lean();

        return { ok: true, msg: list };

    } catch (error) {
        if (typeof applogger !== 'undefined') {
            applogger.error(`listStructuresDAO: ${error.message}`, { stack: error.stack });
        }
        return { ok: false, msg: 'PSTRUCT-04: Error al listar las estructuras.' };
    }
};

/**
 * Calcula la ruta critica (CPM) de una referencia: T_total, la cadena de
 * operaciones que la determina y la carga de tiempo por nodo.
 *
 * @param {{ean?:string, internalCode?:string, quantity?:number}} query
 * @returns {Promise<{ok:boolean, msg:string, data?:object}>}
 */
const getCriticalPathDAO = async ({ ean, internalCode, quantity } = {}) => {
    try {
        const structRes = await getStructureDAO({ ean, internalCode });
        if (!structRes.ok) return structRes;

        const s = structRes.data;
        const cpm = computeCriticalPath(s.bom || [], { quantity });

        return {
            ok: true,
            msg: 'Ruta critica calculada.',
            data: {
                ean: s.ean,
                internalCode: s.internalCode,
                reference: s.reference,
                productName: s.productName,
                ...cpm,
            },
        };
    } catch (error) {
        if (typeof applogger !== 'undefined') {
            applogger.error(`getCriticalPathDAO: ${error.message}`, { stack: error.stack });
        }
        return { ok: false, msg: 'PSTRUCT-05: Error al calcular la ruta critica.' };
    }
};

/**
 * Estima el makespan (tiempo real del lote) con recursos finitos combinando la
 * ruta critica y la carga por nodo. Permite pasar la capacidad (maquinas en
 * paralelo) de cada bodega/area y las horas/dia para expresarlo en dias.
 *
 * @param {{ean?:string, internalCode?:string, quantity?:number, scrap?:number,
 *          capacities?:object, hoursPerDay?:number}} input
 * @returns {Promise<{ok:boolean, msg:string, data?:object}>}
 */
const estimateMakespanDAO = async (input = {}) => {
    try {
        const { ean, internalCode, quantity, scrap, capacities, availability, qualityRate, hoursPerDay } = input;
        const structRes = await getStructureDAO({ ean, internalCode });
        if (!structRes.ok) return structRes;

        const s = structRes.data;
        const cpm = computeCriticalPath(s.bom || [], { quantity });
        const makespan = estimateMakespan(cpm, { quantity, scrap, capacities, availability, qualityRate, hoursPerDay });

        return {
            ok: true,
            msg: 'Makespan estimado.',
            data: {
                ean: s.ean,
                internalCode: s.internalCode,
                reference: s.reference,
                productName: s.productName,
                operationsCount: cpm.operationsCount,
                branches: cpm.branches,
                ...makespan,
            },
        };
    } catch (error) {
        if (typeof applogger !== 'undefined') {
            applogger.error(`estimateMakespanDAO: ${error.message}`, { stack: error.stack });
        }
        return { ok: false, msg: 'PSTRUCT-06: Error al estimar el makespan.' };
    }
};

/**
 * Analisis de factibilidad de la fecha de entrega. Regla dura del negocio: una orden
 * NUNCA puede iniciar antes del dia actual. Si la fecha objetivo no alcanza, devuelve
 * el detalle matematico (horas/dias disponibles vs requeridos) y la fecha mas temprana
 * en que SI se podria entregar (hoy + dias requeridos en calendario laboral).
 *
 * @param {{schedule:object, dueDate?:string, now?:string, calendar:object}} p
 * @returns {object|null}
 */
const buildFeasibility = ({ schedule, dueDate, now, calendar } = {}) => {
    if (!schedule) return null;

    const hpd = calendar.hoursPerDay > 0 ? calendar.hoursPerDay : 8;
    const nowDate = now ? parseDateTime(now) : parseDateTime(getDateTimeCO());
    const requiredHours = schedule.spanHours || 0;
    const requiredDays = Number((requiredHours / hpd).toFixed(2));

    // Fecha de entrega mas temprana posible si se arranca HOY.
    const earliestFinish = addWorkingHours(nowDate, requiredHours, calendar);

    const result = {
        now: formatDateTime(nowDate),
        requiredHours: Number(requiredHours.toFixed(4)),
        requiredDays,
        earliestStart: formatDateTime(nowDate),
        earliestDueDate: formatDateTime(earliestFinish),
        // Campos que dependen de tener fecha objetivo:
        dueDate: dueDate || null,
        feasible: null,
        scheduledStart: null,
        availableHours: null,
        availableDays: null,
        deficitHours: null,
        deficitDays: null,
        reason: null,
    };

    if (dueDate) {
        const due = parseDateTime(dueDate);
        const scheduledStart = subtractWorkingHours(due, requiredHours, calendar);
        const availableHours = workingHoursBetween(nowDate, due, calendar);
        const feasible = scheduledStart.getTime() >= nowDate.getTime();
        const deficitHours = Math.max(0, Number((requiredHours - availableHours).toFixed(4)));

        result.feasible = feasible;
        result.scheduledStart = formatDateTime(scheduledStart);
        result.availableHours = Number(availableHours.toFixed(4));
        result.availableDays = Number((availableHours / hpd).toFixed(2));
        result.deficitHours = deficitHours;
        result.deficitDays = Number((deficitHours / hpd).toFixed(2));
        result.reason = feasible
            ? `Hay ${result.availableDays} días hábiles disponibles y se requieren ${requiredDays}; el inicio (${result.scheduledStart}) es posterior a hoy.`
            : `Se requieren ${requiredDays} días hábiles (${requiredHours.toFixed(1)} h) pero solo hay ${result.availableDays} entre hoy y la entrega: faltan ${result.deficitDays} días. El inicio tendría que ser ${result.scheduledStart}, antes de hoy (${result.now}). La fecha más temprana posible es ${result.earliestDueDate}.`;
    }

    return result;
};

/**
 * Plan completo de una referencia: ruta critica + makespan (capacidad finita,
 * tomada de las maquinas si useMachines) + agendado hacia atras desde el dia D.
 * Es la funcion que alimenta la pantalla de ingreso de orden (fecha + cantidad).
 *
 * @param {{ean?:string, internalCode?:string, quantity?:number, scrap?:number,
 *          capacities?:object, useMachines?:boolean, dueDate?:string, calendar?:object, now?:string}} input
 * @returns {Promise<{ok:boolean, msg:string, data?:object}>}
 */
const planScheduleDAO = async (input = {}) => {
    try {
        const { ean, internalCode, quantity, scrap, dueDate, calendar } = input;
        const structRes = await getStructureDAO({ ean, internalCode });
        if (!structRes.ok) return structRes;
        const s = structRes.data;

        const cpm = computeCriticalPath(s.bom || [], { quantity });

        // Capacidad y disponibilidad por nodo: explicita > derivada de maquinas > default.
        let capacities = input.capacities || {};
        let availability = input.availability || {};
        let capacitySource = input.capacities ? 'explicit' : 'default';
        if (!input.capacities && input.useMachines) {
            const res = await resolveNodeResources(cpm.nodeLoad);
            capacities = res.capacities;
            // No sobreescribir disponibilidad explicita si vino en el input.
            if (!input.availability) availability = res.availability;
            capacitySource = 'machines';
        }
        const qualityRate = input.qualityRate || {};  // tasa de rechazo de Calidad por nodo (what-if)

        const resolvedCal = resolveCalendar(calendar);
        const hoursPerDay = resolvedCal.hoursPerDay;
        const makespan = estimateMakespan(cpm, { quantity, scrap, capacities, availability, qualityRate, hoursPerDay });

        // Agendado hacia atras por macro-fase (Crudo -> Acabados -> Subensamble -> Ensamble).
        // Se calcula siempre (aunque no haya fecha objetivo) para conocer los dias requeridos.
        const schedule = phaseBackwardSchedule(makespan, { dueDate, calendar });

        // Factibilidad: el inicio NUNCA puede ser anterior al dia actual.
        const feasibility = buildFeasibility({ schedule, dueDate, now: input.now, calendar: resolvedCal });

        return {
            ok: true,
            msg: 'Plan calculado.',
            data: {
                ean: s.ean,
                internalCode: s.internalCode,
                reference: s.reference,
                productName: s.productName,
                quantity: makespan.quantity,
                capacitySource,
                criticalPath: { unitTime: cpm.unitTime, totalTime: cpm.totalTime, branches: cpm.branches, path: cpm.path },
                makespan,
                schedule,
                feasibility,
            },
        };
    } catch (error) {
        if (typeof applogger !== 'undefined') {
            applogger.error(`planScheduleDAO: ${error.message}`, { stack: error.stack });
        }
        return { ok: false, msg: 'PSTRUCT-07: Error al calcular el plan/agendado.' };
    }
};

module.exports = {
    segmentEan,
    getStructureDAO,
    listStructuresDAO,
    getCriticalPathDAO,
    estimateMakespanDAO,
    planScheduleDAO,
};
