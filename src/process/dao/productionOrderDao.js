// src/process/dao/productionOrderDao.js
const { applogger, apploggerInfo, apploggerWarn } = require('../../utils/logger');
const productionOrder = require('../model/productionOrder');
const { getStructureDAO } = require('./productStructureDao');
const { computeCriticalPath, estimateMakespan } = require('../helpers/criticalPath');
const { backwardSchedule } = require('../helpers/scheduling');
const { resolveCalendar } = require('../../utils/dateTime');
const { resolveNodeResources } = require('./machineDao');
const machine = require('../model/machine');

// ====================================================================
// Helpers internos
// ====================================================================

/**
 * Normaliza la identidad de un actor (operario/usuario) recibido del frontend o del JWT.
 */
const buildActor = (raw = {}) => ({
    uid: raw.uid ? String(raw.uid).trim() : '',
    userApp: raw.userApp ? String(raw.userApp).trim() : '',
    name: raw.name ? String(raw.name).trim() : '',
    area: raw.area ? String(raw.area).trim() : '',
    subArea: raw.subArea ? String(raw.subArea).trim() : '',
});

/**
 * Orden de trabajo ajustada por merma:  W = ceil( C / (1 - S) ).
 * Si S es invalido (>=1 o <0) se ignora el ajuste para no romper el calculo.
 */
const adjustForScrap = (grossRequirement, scrap = 0) => {
    const s = Number(scrap) || 0;
    if (s <= 0 || s >= 1) return Math.ceil(grossRequirement);
    return Math.ceil(grossRequirement / (1 - s));
};

/**
 * Genera el consecutivo de la OP del año en curso: OP-YYYY-NNN.
 * Cuenta las ordenes existentes del año para el correlativo (suficiente para el piloto).
 */
const generateOrderNumber = async () => {
    const year = new Date().getFullYear();
    const prefix = `OP-${year}-`;
    const count = await productionOrder.countDocuments({ orderNumber: new RegExp(`^${prefix}`) });
    const consecutive = String(count + 1).padStart(3, '0');
    return `${prefix}${consecutive}`;
};

/**
 * Reactivo limitante (convergencia en un nodo de subensamble):
 *   Q_k = min( floor(buenas_i / r_i) ) sobre los componentes que alimentan al nodo.
 * Usa las piezas BUENAS (aceptadas tras scrap y rechazos de Calidad), que son las
 * que realmente se pueden entregar a subensamble/ensamble.
 *
 * @param {Array<{acceptedQuantity?:number, producedQuantity:number, requiredPerUnit:number}>} feeders
 * @returns {number}
 */
const goodQty = (f) => {
    if (f.acceptedQuantity !== undefined && f.acceptedQuantity !== null) return Number(f.acceptedQuantity) || 0;
    // fallback: producido - scrap - rechazo calidad
    return Math.max(0, (Number(f.producedQuantity) || 0) - (Number(f.scrapReal) || 0) - (Number(f.qualityRejected) || 0));
};

const limitingReactant = (feeders = []) => {
    const ratios = feeders
        .filter((f) => Number(f.requiredPerUnit) > 0)
        .map((f) => Math.floor(goodQty(f) / Number(f.requiredPerUnit)));
    return ratios.length ? Math.min(...ratios) : 0;
};

// ====================================================================
// 1. Crear OP: explosion de materiales  (C = Q * B_e,  W = C/(1-S))
// ====================================================================

/**
 * Crea una orden de produccion explotando la estructura (BOM) del producto.
 *
 * @param {object} data - { ean | internalCode, quantity, scrap?, requestedDate, createdBy? }
 * @param {string} dateCreate - fecha-hora generada en el controlador (DD/MM/YYYY HH:MM)
 * @returns {Promise<{ok:boolean, msg:string, data?:object}>}
 */
const createProductionOrderDAO = async (data, dateCreate) => {
    try {
        const { ean, internalCode, quantity, scrap = 0, requestedDate } = data;
        const Q = Number(quantity);

        if (!Q || Q <= 0) {
            return { ok: false, msg: 'OP-01: La cantidad (quantity) debe ser un numero mayor a 0.' };
        }

        // 1. Traer la estructura (BOM) del producto solicitado.
        const structRes = await getStructureDAO({ ean, internalCode });
        if (!structRes.ok) {
            return { ok: false, msg: structRes.msg };
        }
        const structure = structRes.data;

        // 2. Explotar cada linea del BOM a un requerimiento de la OP.
        const orderScrap = Number(scrap) || 0;
        const components = (structure.bom || []).map((line) => {
            const requiredPerUnit = Number(line.requiredQuantity) || 0;
            const grossRequirement = Q * requiredPerUnit;          // C = Q * B_e
            const workQuantity = adjustForScrap(grossRequirement, orderScrap); // W

            return {
                position: line.position,
                level: line.level,
                itemType: line.itemType,
                partCode: line.productCode,
                name: line.name,
                unit: line.unit,
                warehouseCode: line.warehouseCode,
                warehouseName: line.warehouseName,
                nextNode: line.nextNode || null,
                requiredPerUnit,
                grossRequirement,
                scrap: orderScrap,
                workQuantity,
                producedQuantity: 0,
                scrapReal: 0,
                qualityRejected: 0,
                acceptedQuantity: 0,
                deliveredQuantity: 0,
                deficit: workQuantity,                              // arranca = W (nada producido aun)
                standardTime: Number(line.standardTime) || 0,
                status: 'pending',
                timeLog: [],
            };
        });

        if (components.length === 0) {
            return { ok: false, msg: 'OP-02: La estructura no tiene lineas de BOM para explotar.' };
        }

        // 3. Ruta critica (CPM) de la orden: T_total y cadena determinante.
        const cpm = computeCriticalPath(structure.bom || [], { quantity: Q });

        // 3b. Makespan con recursos finitos: capacidad + disponibilidad (paradas) + calidad.
        let capacities = data.capacities || {};
        let availability = data.availability || {};
        if (!data.capacities && data.useMachines) {
            const res = await resolveNodeResources(cpm.nodeLoad);
            capacities = res.capacities;
            if (!data.availability) availability = res.availability;
        }
        const qualityRate = data.qualityRate || {};
        const calendar = data.calendar || {};
        const makespan = estimateMakespan(cpm, {
            quantity: Q, scrap: orderScrap, capacities, availability, qualityRate,
            hoursPerDay: resolveCalendar(calendar).hoursPerDay,
        });

        // 3c. Agendado hacia atras si llega el dia D (dueDate).
        const dueDate = data.dueDate || null;
        const schedule = dueDate ? backwardSchedule(structure.bom || [], makespan, { dueDate, calendar }) : null;

        // 4. Generar consecutivo y persistir.
        const orderNumber = await generateOrderNumber();
        const createdBy = buildActor(data.createdBy || {});

        const newOrder = new productionOrder({
            orderNumber,
            ean: structure.ean,
            internalCode: structure.internalCode,
            reference: structure.reference,
            productName: structure.productName,
            quantity: Q,
            scrap: orderScrap,
            requestedDate: requestedDate || dateCreate,
            dueDate,
            calendar,
            criticalPath: cpm,
            makespan,
            schedule,
            components,
            transfers: [],
            alerts: [],
            status: 'created',
            createdBy,
            auditTrail: [{
                action: 'CREATE',
                modifiedBy: createdBy,
                modifiedAt: dateCreate,
                observation: `OP creada para ${Q} und de ${structure.reference || structure.internalCode}. ${components.length} componentes explotados.`,
                previousState: null,
            }],
            dateCreate,
        });

        const saved = await newOrder.save();

        if (typeof apploggerInfo !== 'undefined') {
            apploggerInfo.info(`[OP] ${orderNumber} creada: ${components.length} componentes, Q=${Q}, S=${orderScrap}.`);
        }

        return { ok: true, msg: `Orden ${orderNumber} creada con exito.`, data: saved.toJSON() };

    } catch (error) {
        if (typeof applogger !== 'undefined') {
            applogger.error(`createProductionOrderDAO: ${error.message}`, { stack: error.stack });
        }
        return { ok: false, msg: 'OP-03: Error al crear la orden de produccion.' };
    }
};

// ====================================================================
// 2. Registrar produccion en piso (lo que el operario digita en la pantalla)
// ====================================================================

/**
 * Registra la cantidad producida por un operario en un nodo para un componente.
 * Suma a lo ya producido, recalcula deficit/estado, registra toma de tiempos y
 * dispara alertas tempranas (faltante en el nodo + convergencia aguas abajo).
 *
 * @param {object} data - { orderNumber, partCode, warehouseCode, producedQuantity,
 *                           scrapReal?, startTime?, endTime?, operator? }
 * @param {string} dateCreate
 * @returns {Promise<{ok:boolean, msg:string, data?:object}>}
 */
const registerNodeOutputDAO = async (data, dateCreate) => {
    try {
        const { orderNumber, partCode, warehouseCode } = data;
        const produced = Number(data.producedQuantity);

        if (!orderNumber || !partCode) {
            return { ok: false, msg: 'OP-10: Se requiere orderNumber y partCode.' };
        }
        if (isNaN(produced) || produced < 0) {
            return { ok: false, msg: 'OP-11: producedQuantity debe ser un numero >= 0.' };
        }

        const order = await productionOrder.findOne({ orderNumber });
        if (!order) {
            return { ok: false, msg: `OP-12: No existe la orden ${orderNumber}.` };
        }

        // 1. Ubicar el componente (por parte y, si llega, por nodo para desambiguar).
        const component = order.components.find((c) =>
            c.partCode === partCode && (!warehouseCode || c.warehouseCode === warehouseCode));

        if (!component) {
            return { ok: false, msg: `OP-13: La parte ${partCode} no pertenece a la orden ${orderNumber}.` };
        }

        const operator = buildActor(data.operator || {});

        // 2. Acumular produccion y merma real; recalcular piezas BUENAS (aceptadas).
        component.producedQuantity += produced;
        component.scrapReal += Number(data.scrapReal) || 0;
        component.acceptedQuantity = Math.max(0,
            component.producedQuantity - component.scrapReal - component.qualityRejected);
        component.deficit = Math.max(0, component.workQuantity - component.acceptedQuantity);

        // 3. Toma de tiempos (si llegan inicio/fin).
        let minutes = 0;
        if (data.startTime && data.endTime) {
            minutes = diffMinutes(data.startTime, data.endTime);
        }
        component.timeLog.push({
            operator,
            startTime: data.startTime || '',
            endTime: data.endTime || '',
            minutes,
            producedQuantity: produced,
        });

        // 4. Estado del componente (segun piezas buenas vs orden de trabajo W).
        component.status = component.acceptedQuantity >= component.workQuantity ? 'completed' : 'in_progress';

        // 5. Alerta temprana de faltante en el nodo (buenas < W).
        const newAlerts = [];
        if (component.deficit > 0) {
            newAlerts.push({
                level: 'warning',
                code: 'SHORTAGE',
                node: component.warehouseCode,
                partCode: component.partCode,
                message: `Faltante en ${component.warehouseName || component.warehouseCode}: ${component.name}. Meta ${component.workQuantity}, buenas ${component.acceptedQuantity} (faltan ${component.deficit}).`,
                expected: component.workQuantity,
                actual: component.acceptedQuantity,
                createdAt: dateCreate,
            });
        }

        // 6. Alerta de convergencia: si este componente alimenta a un nodo (nextNode),
        //    calcular el reactivo limitante con todos los componentes que entregan a ese nodo.
        if (component.nextNode) {
            const feeders = order.components.filter((c) => c.nextNode === component.nextNode);
            const qk = limitingReactant(feeders);
            const targetUnits = order.quantity;
            if (qk < targetUnits) {
                const bottleneck = feeders
                    .filter((f) => Number(f.requiredPerUnit) > 0)
                    .sort((a, b) =>
                        (a.producedQuantity / a.requiredPerUnit) - (b.producedQuantity / b.requiredPerUnit))[0];
                newAlerts.push({
                    level: 'critical',
                    code: 'CONVERGENCE',
                    node: component.nextNode,
                    partCode: bottleneck ? bottleneck.partCode : '',
                    message: `Subensamble en ${component.nextNode} limitado a ${qk}/${targetUnits} und. Cuello de botella: ${bottleneck ? (bottleneck.name || bottleneck.partCode) : 'N/D'}.`,
                    expected: targetUnits,
                    actual: qk,
                    createdAt: dateCreate,
                });
            }
        }

        if (newAlerts.length) {
            order.alerts.push(...newAlerts);
            order.markModified('alerts');
        }

        // 7. Estado global de la orden.
        order.status = order.components.every((c) => c.status === 'completed')
            ? 'completed'
            : 'in_progress';

        order.auditTrail.push({
            action: 'REGISTER_OUTPUT',
            modifiedBy: operator,
            modifiedAt: dateCreate,
            observation: `Reporte de ${produced} und en ${component.warehouseCode} para ${component.partCode}.`,
            previousState: null,
        });

        order.markModified('components');
        const saved = await order.save();

        if (newAlerts.length && typeof apploggerWarn !== 'undefined') {
            apploggerWarn.warn(`[OP] ${orderNumber}: ${newAlerts.length} alerta(s) tras reportar ${component.partCode}.`);
        }

        return {
            ok: true,
            msg: 'Produccion registrada.',
            data: { component: component.toJSON ? component.toJSON() : component, alerts: newAlerts },
        };

    } catch (error) {
        if (typeof applogger !== 'undefined') {
            applogger.error(`registerNodeOutputDAO: ${error.message}`, { stack: error.stack });
        }
        return { ok: false, msg: 'OP-14: Error al registrar la produccion del nodo.' };
    }
};

// ====================================================================
// 2b. Registro de Calidad (fallas/daños en cualquier punto del flujo)
// ====================================================================

/**
 * Registra un rechazo de Calidad sobre una parte en un nodo. Reduce las piezas
 * BUENAS (aceptadas) que ese nodo puede entregar, recalcula deficit/estado y
 * revisa la convergencia aguas abajo (reactivo limitante con piezas buenas).
 *
 * @param {object} data - { orderNumber, partCode, node, rejectedQuantity,
 *                          defectType?, disposition?, observation?, reportedBy? }
 * @param {string} dateCreate
 */
const registerQualityDAO = async (data, dateCreate) => {
    try {
        const { orderNumber, partCode, node } = data;
        const rejected = Number(data.rejectedQuantity);

        if (!orderNumber || !partCode) {
            return { ok: false, msg: 'OP-50: Se requiere orderNumber y partCode.' };
        }
        if (isNaN(rejected) || rejected <= 0) {
            return { ok: false, msg: 'OP-51: rejectedQuantity debe ser un numero mayor a 0.' };
        }

        const order = await productionOrder.findOne({ orderNumber });
        if (!order) return { ok: false, msg: `OP-52: No existe la orden ${orderNumber}.` };

        const component = order.components.find((c) =>
            c.partCode === partCode && (!node || c.warehouseCode === node));
        if (!component) {
            return { ok: false, msg: `OP-53: La parte ${partCode} no pertenece a la orden ${orderNumber}.` };
        }

        const reportedBy = buildActor(data.reportedBy || {});

        // 1. Acumular rechazo y recalcular piezas buenas.
        component.qualityRejected += rejected;
        component.acceptedQuantity = Math.max(0,
            component.producedQuantity - component.scrapReal - component.qualityRejected);
        component.deficit = Math.max(0, component.workQuantity - component.acceptedQuantity);
        component.status = component.acceptedQuantity >= component.workQuantity ? 'completed' : 'in_progress';

        // 2. Guardar el registro de calidad.
        order.qualityReports.push({
            node: component.warehouseCode,
            partCode: component.partCode,
            rejectedQuantity: rejected,
            defectType: data.defectType || '',
            disposition: data.disposition || 'scrap',
            observation: data.observation || '',
            reportedBy,
            reportedAt: dateCreate,
        });

        // 3. Alertas: calidad + convergencia aguas abajo (con piezas buenas).
        const newAlerts = [{
            level: 'critical',
            code: 'QUALITY',
            node: component.warehouseCode,
            partCode: component.partCode,
            message: `Calidad rechazo ${rejected} und de ${component.name} en ${component.warehouseName || component.warehouseCode}` +
                (data.defectType ? ` (${data.defectType})` : '') +
                `. Buenas ${component.acceptedQuantity}/${component.workQuantity}.`,
            expected: component.workQuantity,
            actual: component.acceptedQuantity,
            createdAt: dateCreate,
        }];

        if (component.nextNode) {
            const feeders = order.components.filter((c) => c.nextNode === component.nextNode);
            const qk = limitingReactant(feeders);
            if (qk < order.quantity) {
                newAlerts.push({
                    level: 'critical',
                    code: 'CONVERGENCE',
                    node: component.nextNode,
                    partCode: component.partCode,
                    message: `Subensamble en ${component.nextNode} limitado a ${qk}/${order.quantity} und por calidad en ${component.warehouseCode}.`,
                    expected: order.quantity,
                    actual: qk,
                    createdAt: dateCreate,
                });
            }
        }

        order.alerts.push(...newAlerts);
        order.auditTrail.push({
            action: 'QUALITY_REJECT',
            modifiedBy: reportedBy,
            modifiedAt: dateCreate,
            observation: `Calidad: ${rejected} und no conformes de ${component.partCode} en ${component.warehouseCode}.`,
            previousState: null,
        });

        order.markModified('components');
        order.markModified('alerts');
        order.markModified('qualityReports');
        await order.save();

        return {
            ok: true,
            msg: 'Registro de calidad aplicado.',
            data: { component: component.toJSON ? component.toJSON() : component, alerts: newAlerts },
        };
    } catch (error) {
        if (typeof applogger !== 'undefined') {
            applogger.error(`registerQualityDAO: ${error.message}`, { stack: error.stack });
        }
        return { ok: false, msg: 'OP-54: Error al registrar el reporte de calidad.' };
    }
};

// ====================================================================
// 2c. Registro de Parada (averia / mantenimiento) + recalculo del plan
// ====================================================================

/**
 * Registra una parada de maquina/nodo. Marca la maquina (si llega machineCode),
 * recalcula el makespan y el agendado de la orden con la capacidad disponible
 * actual y reporta el ATRASO generado.
 *
 * @param {object} data - { orderNumber, node, machineCode?, reason?, startTime?, endTime?, reportedBy? }
 * @param {string} dateCreate
 */
const registerDowntimeDAO = async (data, dateCreate) => {
    try {
        const { orderNumber, node } = data;
        if (!orderNumber || !node) {
            return { ok: false, msg: 'OP-60: Se requiere orderNumber y node.' };
        }

        const order = await productionOrder.findOne({ orderNumber });
        if (!order) return { ok: false, msg: `OP-62: No existe la orden ${orderNumber}.` };

        const reportedBy = buildActor(data.reportedBy || {});
        const endTime = data.endTime || '';
        const isOngoing = !endTime;
        const hours = (data.startTime && endTime) ? Number((diffMinutes(data.startTime, endTime) / 60).toFixed(2)) : 0;

        // 1. Si llega machineCode, marcar la maquina en mantenimiento (afecta capacidad).
        if (data.machineCode) {
            await machine.updateOne(
                { machineCode: data.machineCode },
                { $set: { inMaintenance: isOngoing, status: !isOngoing ? true : true, dateUpdate: dateCreate } },
            );
        }

        // 2. Guardar la parada.
        order.downtimes.push({
            node, machineCode: data.machineCode || '', reason: data.reason || 'averia',
            startTime: data.startTime || dateCreate, endTime, hours, isOngoing, reportedBy, reportedAt: dateCreate,
        });

        // 3. Recalcular makespan + agendado con la capacidad disponible ahora.
        const prevMakespan = order.makespan && order.makespan.makespan;
        const cpm = order.criticalPath; // ya trae nodeLoad y unitTime
        let recompute = null;
        if (cpm && Array.isArray(cpm.nodeLoad)) {
            const res = await resolveNodeResources(cpm.nodeLoad);
            const cal = order.calendar || {};
            const makespan = estimateMakespan(cpm, {
                quantity: order.quantity, scrap: order.scrap,
                capacities: res.capacities, availability: res.availability,
                hoursPerDay: resolveCalendar(cal).hoursPerDay,
            });
            const schedule = order.dueDate ? backwardSchedule(order.components, makespan, { dueDate: order.dueDate, calendar: cal }) : null;
            order.makespan = makespan;
            order.schedule = schedule;
            order.markModified('makespan');
            order.markModified('schedule');
            recompute = { makespan: makespan.makespan, makespanDays: makespan.makespanDays, startDateTime: schedule ? schedule.startDateTime : null };
        }

        const delay = (prevMakespan && recompute) ? Number((recompute.makespan - prevMakespan).toFixed(2)) : 0;
        const alert = {
            level: 'critical',
            code: 'DOWNTIME',
            node,
            partCode: data.machineCode || '',
            message: `Parada en ${node}${data.machineCode ? ' (maq ' + data.machineCode + ')' : ''}: ${data.reason || 'averia'}.` +
                (recompute ? ` Nuevo makespan ${recompute.makespan}h (atraso +${delay}h).` : ''),
            expected: prevMakespan || null,
            actual: recompute ? recompute.makespan : null,
            createdAt: dateCreate,
        };
        order.alerts.push(alert);
        order.auditTrail.push({
            action: 'DOWNTIME',
            modifiedBy: reportedBy,
            modifiedAt: dateCreate,
            observation: `Parada en ${node}${data.machineCode ? ' maq ' + data.machineCode : ''}: ${data.reason || 'averia'}.`,
            previousState: prevMakespan ? { makespan: prevMakespan } : null,
        });
        order.markModified('downtimes');
        order.markModified('alerts');
        await order.save();

        return {
            ok: true,
            msg: 'Parada registrada.',
            data: { recompute, delayHours: delay, alert },
        };
    } catch (error) {
        if (typeof applogger !== 'undefined') {
            applogger.error(`registerDowntimeDAO: ${error.message}`, { stack: error.stack });
        }
        return { ok: false, msg: 'OP-64: Error al registrar la parada.' };
    }
};

// ====================================================================
// 3. Transferencia entre nodos (handshake / transaccion de doble via)
// ====================================================================

/**
 * El area origen emite un ticket de transferencia hacia el area destino.
 * Descuenta WIP del origen (deliveredQuantity) y deja el ticket 'in_transit'.
 *
 * @param {object} data - { orderNumber, partCode, fromNode, toNode, sentQuantity, sentBy? }
 */
const createTransferDAO = async (data, dateCreate) => {
    try {
        const { orderNumber, partCode, fromNode, toNode } = data;
        const sentQuantity = Number(data.sentQuantity);

        if (!orderNumber || !partCode || !fromNode || !toNode) {
            return { ok: false, msg: 'OP-20: Se requiere orderNumber, partCode, fromNode y toNode.' };
        }
        if (isNaN(sentQuantity) || sentQuantity <= 0) {
            return { ok: false, msg: 'OP-21: sentQuantity debe ser un numero mayor a 0.' };
        }

        const order = await productionOrder.findOne({ orderNumber });
        if (!order) return { ok: false, msg: `OP-22: No existe la orden ${orderNumber}.` };

        const component = order.components.find((c) => c.partCode === partCode && c.warehouseCode === fromNode);
        if (!component) {
            return { ok: false, msg: `OP-23: La parte ${partCode} no se produce en el nodo ${fromNode}.` };
        }

        component.deliveredQuantity += sentQuantity;

        order.transfers.push({
            partCode,
            fromNode,
            toNode,
            sentQuantity,
            receivedQuantity: 0,
            difference: 0,
            status: 'in_transit',
            sentBy: buildActor(data.sentBy || {}),
            sentAt: dateCreate,
        });

        order.markModified('components');
        const saved = await order.save();
        const ticket = saved.transfers[saved.transfers.length - 1];

        return { ok: true, msg: 'Transferencia emitida (en transito).', data: ticket.toJSON ? ticket.toJSON() : ticket };

    } catch (error) {
        if (typeof applogger !== 'undefined') {
            applogger.error(`createTransferDAO: ${error.message}`, { stack: error.stack });
        }
        return { ok: false, msg: 'OP-24: Error al emitir la transferencia.' };
    }
};

/**
 * El area destino confirma la recepcion. Si recibe menos de lo enviado,
 * se dispara una alerta de "Desabastecimiento en Transito".
 *
 * @param {object} data - { orderNumber, transferId, receivedQuantity, receivedBy? }
 */
const confirmTransferDAO = async (data, dateCreate) => {
    try {
        const { orderNumber, transferId } = data;
        const receivedQuantity = Number(data.receivedQuantity);

        if (!orderNumber || !transferId) {
            return { ok: false, msg: 'OP-30: Se requiere orderNumber y transferId.' };
        }
        if (isNaN(receivedQuantity) || receivedQuantity < 0) {
            return { ok: false, msg: 'OP-31: receivedQuantity debe ser un numero >= 0.' };
        }

        const order = await productionOrder.findOne({ orderNumber });
        if (!order) return { ok: false, msg: `OP-32: No existe la orden ${orderNumber}.` };

        const ticket = order.transfers.id(transferId);
        if (!ticket) return { ok: false, msg: `OP-33: No existe el ticket ${transferId}.` };
        if (ticket.status !== 'in_transit') {
            return { ok: false, msg: `OP-34: El ticket ${transferId} ya fue ${ticket.status}.` };
        }

        ticket.receivedQuantity = receivedQuantity;
        ticket.difference = receivedQuantity - ticket.sentQuantity;   // negativo = faltante
        ticket.status = 'received';
        ticket.receivedBy = buildActor(data.receivedBy || {});
        ticket.receivedAt = dateCreate;

        const newAlerts = [];
        if (ticket.difference < 0) {
            newAlerts.push({
                level: 'critical',
                code: 'TRANSIT_DEFICIT',
                node: ticket.toNode,
                partCode: ticket.partCode,
                message: `Desabastecimiento en transito ${ticket.fromNode} -> ${ticket.toNode}: enviadas ${ticket.sentQuantity}, recibidas ${receivedQuantity} (faltan ${Math.abs(ticket.difference)}).`,
                expected: ticket.sentQuantity,
                actual: receivedQuantity,
                createdAt: dateCreate,
            });
            order.alerts.push(...newAlerts);
            order.markModified('alerts');
        }

        order.auditTrail.push({
            action: 'CONFIRM_TRANSFER',
            modifiedBy: ticket.receivedBy,
            modifiedAt: dateCreate,
            observation: `Recepcion de ${receivedQuantity} und en ${ticket.toNode} (ticket ${transferId}).`,
            previousState: null,
        });

        order.markModified('transfers');
        await order.save();

        return {
            ok: true,
            msg: 'Recepcion confirmada.',
            data: { transfer: ticket.toJSON ? ticket.toJSON() : ticket, alerts: newAlerts },
        };

    } catch (error) {
        if (typeof applogger !== 'undefined') {
            applogger.error(`confirmTransferDAO: ${error.message}`, { stack: error.stack });
        }
        return { ok: false, msg: 'OP-35: Error al confirmar la transferencia.' };
    }
};

// ====================================================================
// 4. Consultas (tablero de control)
// ====================================================================

/**
 * Obtiene una OP completa + un tablero agregado por nodo (bandeja de areas).
 *
 * @param {string} orderNumber
 */
const getProductionOrderDAO = async (orderNumber) => {
    try {
        const order = await productionOrder.findOne({ orderNumber }).lean();
        if (!order) return { ok: false, msg: `OP-40: No existe la orden ${orderNumber}.` };

        // Agregacion por nodo (warehouseCode) para el tablero de planta.
        const byNode = {};
        for (const c of order.components) {
            const key = c.warehouseCode || 'SIN_NODO';
            if (!byNode[key]) {
                byNode[key] = {
                    warehouseCode: key,
                    warehouseName: c.warehouseName || '',
                    components: 0,
                    workQuantity: 0,
                    producedQuantity: 0,
                    deficit: 0,
                    standardMinutes: 0,
                };
            }
            const n = byNode[key];
            n.components += 1;
            n.workQuantity += c.workQuantity;
            n.producedQuantity += c.producedQuantity;
            n.deficit += c.deficit;
            n.standardMinutes += (c.standardTime || 0) * c.workQuantity;
        }

        const board = Object.values(byNode).map((n) => ({
            ...n,
            completion: n.workQuantity > 0 ? Number(((n.producedQuantity / n.workQuantity) * 100).toFixed(1)) : 0,
        }));

        return { ok: true, msg: 'Orden encontrada.', data: { order, board } };

    } catch (error) {
        if (typeof applogger !== 'undefined') {
            applogger.error(`getProductionOrderDAO: ${error.message}`, { stack: error.stack });
        }
        return { ok: false, msg: 'OP-41: Error al consultar la orden.' };
    }
};

/**
 * Lista las ordenes de produccion (resumen para el tablero general).
 * @param {object} filter - { status?, ean? }
 */
const listProductionOrdersDAO = async (filter = {}) => {
    try {
        const query = {};
        if (filter.status) query.status = filter.status;
        if (filter.ean) query.ean = filter.ean;

        const list = await productionOrder
            .find(query)
            .select('orderNumber ean reference productName quantity status requestedDate alerts')
            .sort({ dateCreate: -1 })
            .lean();

        // Adjuntar conteo de alertas criticas por orden (sin traer todo el detalle).
        const summary = list.map((o) => ({
            orderNumber: o.orderNumber,
            ean: o.ean,
            reference: o.reference,
            productName: o.productName,
            quantity: o.quantity,
            status: o.status,
            requestedDate: o.requestedDate,
            criticalAlerts: (o.alerts || []).filter((a) => a.level === 'critical').length,
        }));

        return { ok: true, msg: summary };

    } catch (error) {
        if (typeof applogger !== 'undefined') {
            applogger.error(`listProductionOrdersDAO: ${error.message}`, { stack: error.stack });
        }
        return { ok: false, msg: 'OP-42: Error al listar las ordenes.' };
    }
};

// --------------------------------------------------------------------
// util: diferencia en minutos entre dos timestamps 'DD/MM/YYYY HH:MM'
// --------------------------------------------------------------------
const diffMinutes = (start, end) => {
    const parse = (s) => {
        const [datePart, timePart = '00:00'] = String(s).trim().split(' ');
        const [d, m, y] = datePart.split('/').map(Number);
        const [hh, mm] = timePart.split(':').map(Number);
        return new Date(y, (m || 1) - 1, d || 1, hh || 0, mm || 0).getTime();
    };
    const ms = parse(end) - parse(start);
    return ms > 0 ? Math.round(ms / 60000) : 0;
};

module.exports = {
    createProductionOrderDAO,
    registerNodeOutputDAO,
    registerQualityDAO,
    registerDowntimeDAO,
    createTransferDAO,
    confirmTransferDAO,
    getProductionOrderDAO,
    listProductionOrdersDAO,
    // exportados para pruebas unitarias del piloto
    limitingReactant,
    adjustForScrap,
};
