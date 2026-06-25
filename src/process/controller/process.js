// src/process/controller/process.js
const { getDateTimeCO } = require('../../utils/dateTime');
const {
    getStructureDAO,
    listStructuresDAO,
    getCriticalPathDAO,
    estimateMakespanDAO,
    planScheduleDAO,
} = require('../dao/productStructureDao');
const { upsertMachinesDAO, listMachinesDAO } = require('../dao/machineDao');
const {
    upsertPieceTimesDAO,
    listPieceTimesDAO,
    getPieceTimeDAO,
} = require('../dao/pieceTimeDao');
const { upsertWorkforceDAO, listWorkforceDAO } = require('../dao/workforceDao');
const { getAbsenteeismSummaryDAO } = require('../dao/absenteeismDao');
const { planMonthDAO } = require('../dao/productionPlanningDao');
const {
    createProductionOrderDAO,
    registerNodeOutputDAO,
    registerQualityDAO,
    registerDowntimeDAO,
    createTransferDAO,
    confirmTransferDAO,
    getProductionOrderDAO,
    listProductionOrdersDAO,
} = require('../dao/productionOrderDao');

// ====================================================================
// Estructuras (BOM)
// ====================================================================

// GET /structures  -> lista resumida de referencias cargadas
const getStructures = async (req, res) => {
    try {
        const result = await listStructuresDAO();
        return res.status(result.ok ? 200 : 400).json(result);
    } catch (error) {
        return res.status(500).json({ ok: false, msg: 'CTRL-01: Error al listar estructuras.' });
    }
};

// GET /structure?ean=...  |  ?internalCode=...  -> una estructura completa
const getStructure = async (req, res) => {
    try {
        const { ean, internalCode } = req.query;
        const result = await getStructureDAO({ ean, internalCode });
        return res.status(result.ok ? 200 : 404).json(result);
    } catch (error) {
        return res.status(500).json({ ok: false, msg: 'CTRL-02: Error al consultar la estructura.' });
    }
};

// GET /structure/critical-path?ean=&quantity=  |  ?internalCode=&quantity=
const getCriticalPath = async (req, res) => {
    try {
        const { ean, internalCode, quantity } = req.query;
        const result = await getCriticalPathDAO({ ean, internalCode, quantity: Number(quantity) });
        return res.status(result.ok ? 200 : 404).json(result);
    } catch (error) {
        return res.status(500).json({ ok: false, msg: 'CTRL-03: Error al calcular la ruta critica.' });
    }
};

// POST /structure/makespan  body: { ean|internalCode, quantity, scrap?, capacities?:{BO:n}, hoursPerDay? }
const getMakespan = async (req, res) => {
    try {
        const result = await estimateMakespanDAO(req.body);
        return res.status(result.ok ? 200 : 404).json(result);
    } catch (error) {
        return res.status(500).json({ ok: false, msg: 'CTRL-04: Error al estimar el makespan.' });
    }
};

// POST /structure/schedule  body: { ean|internalCode, quantity, scrap?, dueDate?, capacities?, useMachines?, calendar? }
// Plan completo (ruta critica + makespan + agendado hacia atras) para la pantalla de ingreso de OP.
const planSchedule = async (req, res) => {
    try {
        const result = await planScheduleDAO(req.body);
        return res.status(result.ok ? 200 : 404).json(result);
    } catch (error) {
        return res.status(500).json({ ok: false, msg: 'CTRL-05: Error al calcular el plan/agendado.' });
    }
};

// ====================================================================
// Maquinas (capacidad de los nodos)
// ====================================================================

// POST /machines  body: { machines:[{ machineCode, centerCode, centerName, capacity, ... }] }
const loadMachines = async (req, res) => {
    try {
        const dateCreate = getDateTimeCO();
        const machines = Array.isArray(req.body) ? req.body : (req.body.machines || []);
        const result = await upsertMachinesDAO(machines, dateCreate);
        return res.status(result.ok ? 201 : 400).json(result);
    } catch (error) {
        return res.status(500).json({ ok: false, msg: 'CTRL-06: Error al cargar maquinas.' });
    }
};

// GET /machines?centerCode=&status=
const getMachines = async (req, res) => {
    try {
        const filter = {};
        if (req.query.centerCode) filter.centerCode = req.query.centerCode;
        if (req.query.status !== undefined) filter.status = req.query.status === 'true';
        const result = await listMachinesDAO(filter);
        return res.status(result.ok ? 200 : 400).json(result);
    } catch (error) {
        return res.status(500).json({ ok: false, msg: 'CTRL-07: Error al listar maquinas.' });
    }
};

// ====================================================================
// Tiempos de piezas (operaciones/tareas por producto)
// ====================================================================

// POST /piece-times  body: [ {productCode, ...} ]  o  { pieceTimes:[...] }
const loadPieceTimes = async (req, res) => {
    try {
        const dateCreate = getDateTimeCO();
        const items = Array.isArray(req.body) ? req.body : (req.body.pieceTimes || []);
        const result = await upsertPieceTimesDAO(items, dateCreate);
        return res.status(result.ok ? 201 : 400).json(result);
    } catch (error) {
        return res.status(500).json({ ok: false, msg: 'CTRL-20: Error al cargar tiempos de piezas.' });
    }
};

// GET /piece-times?warehouseCode=&inventoryType=&productCode=&withTasks=&limit=
const getPieceTimes = async (req, res) => {
    try {
        const filter = {
            warehouseCode: req.query.warehouseCode,
            inventoryType: req.query.inventoryType,
            productCode: req.query.productCode,
            withTasks: req.query.withTasks === 'true',
            limit: req.query.limit,
        };
        const result = await listPieceTimesDAO(filter);
        return res.status(result.ok ? 200 : 400).json(result);
    } catch (error) {
        return res.status(500).json({ ok: false, msg: 'CTRL-21: Error al listar tiempos de piezas.' });
    }
};

// GET /piece-times/:productCode  -> documento completo con tareas
const getPieceTime = async (req, res) => {
    try {
        const result = await getPieceTimeDAO(req.params.productCode);
        return res.status(result.ok ? 200 : 404).json(result);
    } catch (error) {
        return res.status(500).json({ ok: false, msg: 'CTRL-22: Error al consultar tiempos del producto.' });
    }
};

// ====================================================================
// Mano de obra (capacidad de personal por nodo)
// ====================================================================

// POST /workforce  body: [ {warehouseCode, headcount, ...} ]  o  { workforce:[...] }
const loadWorkforce = async (req, res) => {
    try {
        const dateCreate = getDateTimeCO();
        const items = Array.isArray(req.body) ? req.body : (req.body.workforce || []);
        const result = await upsertWorkforceDAO(items, dateCreate);
        return res.status(result.ok ? 201 : 400).json(result);
    } catch (error) {
        return res.status(500).json({ ok: false, msg: 'CTRL-23: Error al cargar mano de obra.' });
    }
};

// GET /workforce?warehouseCode=&area=&status=
const getWorkforce = async (req, res) => {
    try {
        const filter = {
            warehouseCode: req.query.warehouseCode,
            area: req.query.area,
            status: req.query.status,
        };
        const result = await listWorkforceDAO(filter);
        return res.status(result.ok ? 200 : 400).json(result);
    } catch (error) {
        return res.status(500).json({ ok: false, msg: 'CTRL-24: Error al listar mano de obra.' });
    }
};

// GET /absenteeism?period=MM/YYYY  -> resumen de ausentismo por nodo y totales del mes
const getAbsenteeism = async (req, res) => {
    try {
        const result = await getAbsenteeismSummaryDAO(req.query.period);
        return res.status(result.ok ? 200 : 400).json(result);
    } catch (error) {
        return res.status(500).json({ ok: false, msg: 'CTRL-25: Error al consultar el ausentismo.' });
    }
};

// POST /plan-month  body: { planningMonth, planningYear, assemblyLine?, useMachines?, useWorkforce?, usePieceTimes?, useAbsenteeism?, scrap?, calendar?, now? }
// Fase 2: planeacion multi-referencia del mes (agendado hacia atras por lote + contencion por nodo + datos Gantt).
const planMonth = async (req, res) => {
    try {
        const result = await planMonthDAO(req.body);
        return res.status(result.ok ? 200 : 400).json(result);
    } catch (error) {
        return res.status(500).json({ ok: false, msg: 'CTRL-26: Error al calcular el plan mensual.' });
    }
};

// ====================================================================
// Ordenes de produccion
// ====================================================================

// POST /orders  body: { ean | internalCode, quantity, scrap?, requestedDate?, createdBy? }
const createOrder = async (req, res) => {
    try {
        const dateCreate = getDateTimeCO();
        const result = await createProductionOrderDAO(req.body, dateCreate);
        return res.status(result.ok ? 201 : 400).json(result);
    } catch (error) {
        return res.status(500).json({ ok: false, msg: 'CTRL-10: Error al crear la orden.' });
    }
};

// GET /orders?status=&ean=  -> resumen de ordenes
const getOrders = async (req, res) => {
    try {
        const result = await listProductionOrdersDAO(req.query);
        return res.status(result.ok ? 200 : 400).json(result);
    } catch (error) {
        return res.status(500).json({ ok: false, msg: 'CTRL-11: Error al listar ordenes.' });
    }
};

// GET /orders/:orderNumber  -> orden completa + tablero por nodo
const getOrder = async (req, res) => {
    try {
        const result = await getProductionOrderDAO(req.params.orderNumber);
        return res.status(result.ok ? 200 : 404).json(result);
    } catch (error) {
        return res.status(500).json({ ok: false, msg: 'CTRL-12: Error al consultar la orden.' });
    }
};

// POST /orders/output  body: { orderNumber, partCode, warehouseCode, producedQuantity, scrapReal?, startTime?, endTime?, operator? }
const registerOutput = async (req, res) => {
    try {
        const dateCreate = getDateTimeCO();
        const result = await registerNodeOutputDAO(req.body, dateCreate);
        return res.status(result.ok ? 200 : 400).json(result);
    } catch (error) {
        return res.status(500).json({ ok: false, msg: 'CTRL-13: Error al registrar produccion.' });
    }
};

// POST /orders/quality  body: { orderNumber, partCode, node, rejectedQuantity, defectType?, disposition?, observation?, reportedBy? }
const registerQuality = async (req, res) => {
    try {
        const dateCreate = getDateTimeCO();
        const result = await registerQualityDAO(req.body, dateCreate);
        return res.status(result.ok ? 200 : 400).json(result);
    } catch (error) {
        return res.status(500).json({ ok: false, msg: 'CTRL-16: Error al registrar calidad.' });
    }
};

// POST /orders/downtime  body: { orderNumber, node, machineCode?, reason?, startTime?, endTime?, reportedBy? }
const registerDowntime = async (req, res) => {
    try {
        const dateCreate = getDateTimeCO();
        const result = await registerDowntimeDAO(req.body, dateCreate);
        return res.status(result.ok ? 200 : 400).json(result);
    } catch (error) {
        return res.status(500).json({ ok: false, msg: 'CTRL-17: Error al registrar la parada.' });
    }
};

// POST /orders/transfer  body: { orderNumber, partCode, fromNode, toNode, sentQuantity, sentBy? }
const createTransfer = async (req, res) => {
    try {
        const dateCreate = getDateTimeCO();
        const result = await createTransferDAO(req.body, dateCreate);
        return res.status(result.ok ? 201 : 400).json(result);
    } catch (error) {
        return res.status(500).json({ ok: false, msg: 'CTRL-14: Error al emitir la transferencia.' });
    }
};

// POST /orders/transfer/confirm  body: { orderNumber, transferId, receivedQuantity, receivedBy? }
const confirmTransfer = async (req, res) => {
    try {
        const dateCreate = getDateTimeCO();
        const result = await confirmTransferDAO(req.body, dateCreate);
        return res.status(result.ok ? 200 : 400).json(result);
    } catch (error) {
        return res.status(500).json({ ok: false, msg: 'CTRL-15: Error al confirmar la transferencia.' });
    }
};

module.exports = {
    getStructures,
    getStructure,
    getCriticalPath,
    getMakespan,
    planSchedule,
    loadMachines,
    getMachines,
    loadPieceTimes,
    getPieceTimes,
    getPieceTime,
    loadWorkforce,
    getWorkforce,
    getAbsenteeism,
    planMonth,
    createOrder,
    getOrders,
    getOrder,
    registerOutput,
    registerQuality,
    registerDowntime,
    createTransfer,
    confirmTransfer,
};
