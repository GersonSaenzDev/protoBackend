// src/process/model/productStructure.js
const { Schema, model } = require('mongoose');

// Tipo de item dentro de la explosion BOM (mapeado desde la columna 'I' del Excel)
//   P / p  -> 'product'      (parte/proceso fabricado)
//   R / r  -> 'rawMaterial'  (materia prima / insumo)
const ITEM_TYPES = ['product', 'rawMaterial'];

// Estado del registro dentro del piloto de estructuras
const STATUS = ['active', 'inactive'];

// Entrada de auditoria estandar del proyecto
const AuditTrailSchema = new Schema({
    action: { type: String, required: true, trim: true },
    modifiedBy: { type: String, trim: true },                    // uid / userApp del que ejecuta
    modifiedAt: { type: String, required: true },                // DD/MM/YYYY HH:MM
    observation: { type: String, trim: true },
    previousState: { type: Schema.Types.Mixed },
}, { _id: false });

// -------------------------------------------------------------------
// Una linea de la explosion de materiales (una fila del Excel, filas tipo P/R)
// -------------------------------------------------------------------
const BomLineSchema = new Schema({
    position: { type: Number },                                  // orden original de aparicion en la hoja (0..n)
    level: { type: Number, required: true },                     // nivel BOM, derivado del prefijo numerico de 'Nombre'
    itemType: { type: String, enum: ITEM_TYPES, required: true },// columna I normalizada (P->product, R->rawMaterial)
    rawType: { type: String, trim: true },                       // valor original de la columna I (P, p, R, r, m...)

    productCode: { type: String, trim: true },                   // columna Producto (0117-610867)
    name: { type: String, trim: true },                          // columna Nombre, sin el prefijo de nivel

    baseQuantity: { type: Number, default: 0 },                  // Cantidad Base
    requiredQuantity: { type: Number, default: 0 },              // Cantidad Requerida
    standardTime: { type: Number, default: 0 },                  // Tiempo MO (tiempo estandar de mano de obra)
    lastPurchasePrice: { type: Number, default: 0 },             // Ult.Precio Compra
    unit: { type: String, trim: true },                          // UN (Un, Kg, M2, ...)

    warehouseCode: { type: String, trim: true },                 // BO (codigo de bodega / subarea: AE, AR, PH, CR...)
    warehouseName: { type: String, trim: true },                 // Nombre Bodega (ACABADOS ESMALTE, ARSOL...)
    piecesCount: { type: Number, default: 0 },                   // No.Piezas

    // -------------------------------------------------------------------
    // Grafo de ruta de procesos (derivado en el importador, no viene explicito en el Excel)
    // Construido con la logica de pila por niveles: una linea "entrega" a su padre.
    // -------------------------------------------------------------------
    nextNode: { type: String, trim: true, default: null },       // siguiente_nodo: bodega a la que entrega esta linea
    parallelDependencies: [{ type: String }],                    // bodegas que entregan a esta linea (en paralelo)
}, { _id: false });

// -------------------------------------------------------------------
// Documento principal: una referencia de producto con su estructura BOM completa
// -------------------------------------------------------------------
const ProductStructureSchema = new Schema({

    // -------------------------------------------------------------------
    // BLOQUE 1: Identificacion de la referencia (cruzada con Base.xlsx)
    // -------------------------------------------------------------------
    internalCode: { type: String, trim: true, required: true },  // codigo interno = nombre de la hoja (01164)
    ean: { type: String, trim: true },                           // EAN (7706060011644) desde Base.xlsx
    reference: { type: String, trim: true },                     // referencia comercial (AT1015N N) desde Base.xlsx
    productName: { type: String, trim: true },                   // nombre del producto raiz (fila ESTRUCTURA PRODUCTO)
    sourceFile: { type: Number },                                // numero de archivo Portafolio 2026 (1..7)
    baseQuantity: { type: Number, default: 1 },                  // Cantidad de la cabecera (ESTRUCTURA PRODUCTO ... Cantidad 1.0000)

    // -------------------------------------------------------------------
    // BLOQUE 2: Explosion de materiales / ruta de procesos
    // -------------------------------------------------------------------
    bom: { type: [BomLineSchema], default: [] },

    // -------------------------------------------------------------------
    // BLOQUE 3: Estado y auditoria
    // -------------------------------------------------------------------
    status: { type: String, enum: STATUS, default: 'active', required: true },
    auditTrail: { type: [AuditTrailSchema], default: [] },
    dateCreate: { type: String },                                // DD/MM/YYYY

}, { collection: 'productStructures' });

// -------------------------------------------------------------------
// INDICES
// -------------------------------------------------------------------
ProductStructureSchema.index({ internalCode: 1 }, { unique: true });
ProductStructureSchema.index({ ean: 1 });
ProductStructureSchema.index({ reference: 1 });
ProductStructureSchema.index({ sourceFile: 1 });
ProductStructureSchema.index({ status: 1 });

// Consultas sobre las lineas de la explosion
ProductStructureSchema.index({ 'bom.warehouseCode': 1 });
ProductStructureSchema.index({ 'bom.productCode': 1 });

ProductStructureSchema.method('toJSON', function () {
    const { __v, ...object } = this.toObject();
    return object;
});

module.exports = model('ProductStructure', ProductStructureSchema);
module.exports.ITEM_TYPES = ITEM_TYPES;
module.exports.STATUS = STATUS;
