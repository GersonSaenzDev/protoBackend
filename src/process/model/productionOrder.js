// src/process/model/productionOrder.js
const { Schema, model } = require('mongoose');

// Estado global de la orden de produccion (OP)
const ORDER_STATUS = ['created', 'in_progress', 'completed', 'closed', 'cancelled'];

// Estado de un componente / linea de la explosion dentro de la OP
//   pending      -> aun no se reporta produccion
//   in_progress  -> se reporto produccion parcial
//   completed    -> producido >= orden de trabajo ajustada (W)
//   shortage     -> se cerro el nodo con deficit (producido < W)
const COMPONENT_STATUS = ['pending', 'in_progress', 'completed', 'shortage'];

// Estado de un ticket de transferencia (handshake entre areas)
const TRANSFER_STATUS = ['in_transit', 'received', 'rejected'];

// Severidad de las alertas del tablero de control
const ALERT_LEVELS = ['info', 'warning', 'critical'];

// Identidad del operario / usuario (tomada del payload del frontend o del JWT)
const ActorSchema = new Schema({
    uid: { type: String, trim: true },
    userApp: { type: String, trim: true },
    name: { type: String, trim: true },
    area: { type: String, trim: true },
    subArea: { type: String, trim: true },
}, { _id: false });

// Registro de toma de tiempos: inicio/fin de tarea por nodo (pantalla tactil en piso)
const TimeLogSchema = new Schema({
    operator: { type: ActorSchema },
    startTime: { type: String },                                 // DD/MM/YYYY HH:MM
    endTime: { type: String },                                   // DD/MM/YYYY HH:MM
    minutes: { type: Number, default: 0 },                       // duracion real calculada
    producedQuantity: { type: Number, default: 0 },              // piezas reportadas en esta sesion
}, { _id: false });

// -------------------------------------------------------------------
// Un componente de la explosion de materiales para ESTA orden (C = Q * requerido)
// Cada documento de OP guarda la lista completa de componentes ya "explotados".
// -------------------------------------------------------------------
const ComponentRequirementSchema = new Schema({
    position: { type: Number },                                  // orden original en el BOM
    level: { type: Number },                                     // nivel BOM (profundidad)
    itemType: { type: String },                                  // product | rawMaterial

    partCode: { type: String, trim: true },                      // codigo de la parte/pieza (Producto)
    name: { type: String, trim: true },                          // nombre de la operacion/parte
    unit: { type: String, trim: true },                          // UN

    // Nodo (subarea/bodega) responsable de producir este componente
    warehouseCode: { type: String, trim: true },                 // BO
    warehouseName: { type: String, trim: true },                 // Nombre Bodega
    nextNode: { type: String, trim: true, default: null },       // bodega a la que entrega (grafo de ruta)

    // --- Calculo de requerimientos ---
    requiredPerUnit: { type: Number, default: 0 },               // Cantidad Requerida por 1 unidad de producto
    grossRequirement: { type: Number, default: 0 },              // C = Q * requiredPerUnit
    scrap: { type: Number, default: 0 },                         // S aplicado a este componente (0..1)
    workQuantity: { type: Number, default: 0 },                  // W = ceil(C / (1 - S)) -> orden de trabajo

    // --- Avance real reportado en piso ---
    producedQuantity: { type: Number, default: 0 },              // suma de lo reportado por el/los operario(s)
    scrapReal: { type: Number, default: 0 },                     // merma real de proceso
    qualityRejected: { type: Number, default: 0 },               // piezas rechazadas por Calidad (fallas/daños)
    acceptedQuantity: { type: Number, default: 0 },              // BUENAS = producido - scrap - rechazo Calidad
    deliveredQuantity: { type: Number, default: 0 },             // transferido al siguiente nodo (handshake)
    deficit: { type: Number, default: 0 },                       // W - aceptadas (positivo = falta entregar buenas)

    standardTime: { type: Number, default: 0 },                  // Tiempo MO unitario (del BOM)
    status: { type: String, enum: COMPONENT_STATUS, default: 'pending' },
    timeLog: { type: [TimeLogSchema], default: [] },
}, { _id: true });

// -------------------------------------------------------------------
// Ticket de transferencia entre nodos (transaccion de doble via / handshake)
// -------------------------------------------------------------------
const TransferSchema = new Schema({
    partCode: { type: String, trim: true },
    fromNode: { type: String, trim: true, required: true },      // warehouseCode origen
    toNode: { type: String, trim: true, required: true },        // warehouseCode destino
    sentQuantity: { type: Number, default: 0 },                  // lo que declara el area origen
    receivedQuantity: { type: Number, default: 0 },              // lo que confirma el area destino
    difference: { type: Number, default: 0 },                    // received - sent (negativo = faltante en transito)
    status: { type: String, enum: TRANSFER_STATUS, default: 'in_transit' },
    sentBy: { type: ActorSchema },
    sentAt: { type: String },                                    // DD/MM/YYYY HH:MM
    receivedBy: { type: ActorSchema },
    receivedAt: { type: String },
}, { _id: true });

// -------------------------------------------------------------------
// Alerta del tablero de control (faltantes, desabastecimiento en transito, etc.)
// -------------------------------------------------------------------
const AlertSchema = new Schema({
    level: { type: String, enum: ALERT_LEVELS, default: 'warning' },
    code: { type: String, trim: true },                          // SHORTAGE | TRANSIT_DEFICIT | CONVERGENCE | QUALITY | DOWNTIME
    node: { type: String, trim: true },                          // warehouseCode afectado
    partCode: { type: String, trim: true },
    message: { type: String, trim: true },
    expected: { type: Number },
    actual: { type: Number },
    createdAt: { type: String },
}, { _id: false });

// -------------------------------------------------------------------
// Registro de Calidad: fallas/daños detectados en cualquier nodo del flujo.
// -------------------------------------------------------------------
const QualityReportSchema = new Schema({
    node: { type: String, trim: true, required: true },          // warehouseCode donde se detecta
    partCode: { type: String, trim: true },
    rejectedQuantity: { type: Number, required: true },          // piezas no conformes
    defectType: { type: String, trim: true },                    // tipo de falla/daño
    disposition: { type: String, trim: true, default: 'scrap' }, // scrap | rework | use_as_is
    observation: { type: String, trim: true },
    reportedBy: { type: ActorSchema },
    reportedAt: { type: String },
}, { _id: true });

// -------------------------------------------------------------------
// Parada de maquina: averia o mantenimiento que afecta la produccion.
// -------------------------------------------------------------------
const DowntimeSchema = new Schema({
    node: { type: String, trim: true, required: true },          // warehouseCode afectado
    machineCode: { type: String, trim: true },                   // maquina detenida (opcional)
    reason: { type: String, trim: true },                        // averia | mantenimiento_preventivo | ...
    startTime: { type: String },                                 // DD/MM/YYYY HH:MM
    endTime: { type: String },                                   // vacio = sigue detenida
    hours: { type: Number, default: 0 },                         // duracion (si hay fin)
    isOngoing: { type: Boolean, default: true },
    reportedBy: { type: ActorSchema },
    reportedAt: { type: String },
}, { _id: true });

// Entrada de auditoria estandar del proyecto
const AuditTrailSchema = new Schema({
    action: { type: String, required: true, trim: true },
    modifiedBy: { type: ActorSchema },
    modifiedAt: { type: String, required: true },
    observation: { type: String, trim: true },
    previousState: { type: Schema.Types.Mixed },
}, { _id: false });

// -------------------------------------------------------------------
// Documento principal: una Orden de Produccion (OP)
// -------------------------------------------------------------------
const ProductionOrderSchema = new Schema({

    // -------------------------------------------------------------------
    // BLOQUE 1: Identificacion de la OP
    // -------------------------------------------------------------------
    orderNumber: { type: String, trim: true, required: true },   // OP-2026-001
    ean: { type: String, trim: true },                           // EAN-13 del producto solicitado
    internalCode: { type: String, trim: true },                  // codigo interno (01164)
    reference: { type: String, trim: true },                     // referencia comercial
    productName: { type: String, trim: true },

    quantity: { type: Number, required: true },                  // Q solicitada (estufas a producir)
    scrap: { type: Number, default: 0 },                         // S por defecto de la orden (0..1)
    requestedDate: { type: String },                             // DD/MM/YYYY

    dueDate: { type: String },                                   // dia D objetivo de finalizacion (DD/MM/YYYY HH:MM)
    calendar: { type: Schema.Types.Mixed },                      // calendario usado (turnos/dias) para recomputar

    // Ruta critica (CPM) calculada al crear la OP:
    //   { unitTime, totalTime, operationsCount, path:[...], nodeLoad:[...] }
    criticalPath: { type: Schema.Types.Mixed },
    // Makespan con recursos finitos: { fillTime, cycleTime, makespan, bottleneckNode, nodes:[...] }
    makespan: { type: Schema.Types.Mixed },
    // Agendado hacia atras: { startDateTime, spanHours, criticalChain, areas:[{start,finish,critical}] }
    schedule: { type: Schema.Types.Mixed },

    // -------------------------------------------------------------------
    // BLOQUE 2: Explosion de materiales y flujo
    // -------------------------------------------------------------------
    components: { type: [ComponentRequirementSchema], default: [] },
    transfers: { type: [TransferSchema], default: [] },
    qualityReports: { type: [QualityReportSchema], default: [] },
    downtimes: { type: [DowntimeSchema], default: [] },
    alerts: { type: [AlertSchema], default: [] },

    // -------------------------------------------------------------------
    // BLOQUE 3: Estado y auditoria
    // -------------------------------------------------------------------
    status: { type: String, enum: ORDER_STATUS, default: 'created', required: true },
    auditTrail: { type: [AuditTrailSchema], default: [] },
    createdBy: { type: ActorSchema },
    dateCreate: { type: String },                                // DD/MM/YYYY HH:MM

}, { collection: 'productionOrders' });

// -------------------------------------------------------------------
// INDICES
// -------------------------------------------------------------------
ProductionOrderSchema.index({ orderNumber: 1 }, { unique: true });
ProductionOrderSchema.index({ ean: 1, status: 1 });
ProductionOrderSchema.index({ internalCode: 1 });
ProductionOrderSchema.index({ status: 1, requestedDate: 1 });
ProductionOrderSchema.index({ 'components.warehouseCode': 1, status: 1 });

ProductionOrderSchema.method('toJSON', function () {
    const { __v, ...object } = this.toObject();
    return object;
});

module.exports = model('ProductionOrder', ProductionOrderSchema);
module.exports.ORDER_STATUS = ORDER_STATUS;
module.exports.COMPONENT_STATUS = COMPONENT_STATUS;
module.exports.TRANSFER_STATUS = TRANSFER_STATUS;
module.exports.ALERT_LEVELS = ALERT_LEVELS;
