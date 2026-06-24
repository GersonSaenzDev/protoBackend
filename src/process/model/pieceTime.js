// src/process/model/pieceTime.js
// -------------------------------------------------------------------
// Tiempos de piezas: tabla de operaciones (tareas) por producto fabricado.
// Origen: src/assets/TIEMPOS DE PIEZAS.xlsx (hoja plana, una fila = una tarea).
//
// El grano del Excel es la tarea (NT) dentro de un producto. Como cada productCode
// pertenece a una sola bodega, aqui se agrupa por producto (cabecera) con un arreglo
// de tareas, espejando la forma de productStructure (referencia + bom[]).
//
// Enlace con el resto del ecosistema:
//   warehouseCode (C / Bodega)  <->  warehouseCode (BO) del BOM en productStructure.
//   stationCode   (K / PGM)     ->   catalogo de puestos/grupos/maquinas (PGM, no es machineCode).
// -------------------------------------------------------------------
const { Schema, model } = require('mongoose');

// Tipo de inventario (columna A): P->product, R->rawMaterial, T->finishedGood (Terminado).
// Se conserva el valor crudo en rawInventory por si aparecen otros casos.
const INVENTORY_TYPES = ['product', 'rawMaterial', 'finishedGood', 'other'];

const STATUS = ['active', 'inactive'];

// -------------------------------------------------------------------
// Una operacion/tarea del producto (una fila del Excel)
// -------------------------------------------------------------------
const PieceTimeTaskSchema = new Schema({
    position: { type: Number },                                  // orden de aparicion en la hoja (0..n)
    taskNumber: { type: Number },                                // NT: numero/secuencia de la tarea (10, 20, 30...)
    taskName: { type: String, trim: true },                      // Nombre Tarea

    timeH: { type: Number, default: 0 },                         // Tiempo H (horas-hombre por pieza)
    nh: { type: Number, default: 0 },                            // NH (numero de operarios/horas asociadas)
    timeM: { type: Number, default: 0 },                         // Tiempo M (tiempo maquina por pieza)
    piecesPerHour: { type: Number, default: 0 },                 // Piezas X Hora (rendimiento de la operacion)
    timeType: { type: String, trim: true },                      // columna O normalizada (R / H / E)

    stationCode: { type: String, trim: true },                   // PGM: codigo de puesto / grupo / maquina
    stationName: { type: String, trim: true },                   // Nombre Puesto/Grupo/Maquina

    sourceDate: { type: String, trim: true },                    // F.Creacion original del Excel (DD/MM/YYYY)
}, { _id: false });

// -------------------------------------------------------------------
// Documento principal: un producto con todas sus tareas y tiempos
// -------------------------------------------------------------------
const PieceTimeSchema = new Schema({
    productCode: { type: String, trim: true, required: true },   // Producto (0000-600121)
    productName: { type: String, trim: true },                   // Nombre Producto

    inventoryType: { type: String, enum: INVENTORY_TYPES, default: 'other' }, // A normalizada (P/R/T)
    rawInventory: { type: String, trim: true },                  // A cruda (P/p, R/r, T/t)
    inventoryName: { type: String, trim: true },                 // Nom. Inventario (PLANTA)

    warehouseCode: { type: String, trim: true },                 // Bodega (CR, PT, PD...) = BO del BOM

    tasks: { type: [PieceTimeTaskSchema], default: [] },

    // Derivados utiles para agendado/costeo (se recalculan en cada carga)
    taskCount: { type: Number, default: 0 },                     // numero de tareas
    totalTimeH: { type: Number, default: 0 },                    // suma de timeH (horas-hombre por pieza)
    totalTimeM: { type: Number, default: 0 },                    // suma de timeM (tiempo maquina por pieza)

    status: { type: String, enum: STATUS, default: 'active', required: true },
    dateCreate: { type: String },                                // DD/MM/YYYY HH:MM
    dateUpdate: { type: String },
}, { collection: 'pieceTimes' });

// -------------------------------------------------------------------
// INDICES
// -------------------------------------------------------------------
PieceTimeSchema.index({ productCode: 1 }, { unique: true });
PieceTimeSchema.index({ warehouseCode: 1 });
PieceTimeSchema.index({ inventoryType: 1 });
PieceTimeSchema.index({ status: 1 });
PieceTimeSchema.index({ 'tasks.stationCode': 1 });

PieceTimeSchema.method('toJSON', function () {
    const { __v, ...object } = this.toObject();
    return object;
});

module.exports = model('PieceTime', PieceTimeSchema);
module.exports.INVENTORY_TYPES = INVENTORY_TYPES;
module.exports.STATUS = STATUS;
