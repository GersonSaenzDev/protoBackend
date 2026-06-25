// src/process/routes.js
// RUTA BASE: /api/v1/process
const { Router } = require('express');
const {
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
} = require('./controller/process');

const router = Router();

// --- Estructuras (BOM) ---
router.get('/structures', [], getStructures);          // lista de referencias cargadas
router.get('/structure', [], getStructure);            // ?ean= | ?internalCode=
router.get('/structure/critical-path', [], getCriticalPath); // CPM: ?ean=&quantity=
router.post('/structure/makespan', [], getMakespan);   // makespan recursos finitos (body con capacities)
router.post('/structure/schedule', [], planSchedule);  // plan + agendado hacia atras (dueDate)

// --- Maquinas (capacidad de los nodos) ---
router.post('/machines', [], loadMachines);            // carga masiva de maquinas
router.get('/machines', [], getMachines);              // ?centerCode= ?status=

// --- Tiempos de piezas (operaciones/tareas por producto) ---
router.post('/piece-times', [], loadPieceTimes);       // carga masiva de tiempos de piezas
router.get('/piece-times', [], getPieceTimes);         // ?warehouseCode= ?inventoryType= ?productCode= ?withTasks= ?limit=
router.get('/piece-times/:productCode', [], getPieceTime); // documento completo de un producto

// --- Mano de obra (capacidad de personal por nodo) ---
router.post('/workforce', [], loadWorkforce);          // carga/override manual de mano de obra por nodo
router.get('/workforce', [], getWorkforce);            // ?warehouseCode= ?area= ?status=

// --- Ausentismo / disponibilidad (mes anterior) ---
router.get('/absenteeism', [], getAbsenteeism);        // ?period=MM/YYYY  (resumen por nodo + totales)

// --- Fase 2: planeacion multi-referencia del mes ---
router.post('/plan-month', [], planMonth);             // agendado hacia atras del mes + contencion + Gantt

// --- Ordenes de produccion ---
router.post('/orders', [], createOrder);               // crear OP (explosion de materiales)
router.get('/orders', [], getOrders);                  // ?status= ?ean=
router.get('/orders/:orderNumber', [], getOrder);      // OP completa + tablero por nodo

router.post('/orders/output', [], registerOutput);     // registrar produccion en un nodo
router.post('/orders/quality', [], registerQuality);   // registrar rechazo de Calidad (en cualquier nodo)
router.post('/orders/downtime', [], registerDowntime); // registrar parada de maquina (recalcula plan)
router.post('/orders/transfer', [], createTransfer);   // emitir ticket de transferencia
router.post('/orders/transfer/confirm', [], confirmTransfer); // confirmar recepcion (handshake)

module.exports = router;
