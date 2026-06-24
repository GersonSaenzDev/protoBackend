// src/utils/trackingMapper.js
/**
 * Esta función toma los datos crudos de un cliente y devuelve
 * un objeto formateado para el esquema OrderTracking.
 * * @param {String} clientType - El tipo de cliente ('EASY', 'EXITO', 'FALABELLA', etc.)
 * @param {Object} data - El objeto de datos original procesado por el DAO del cliente
 * @returns {Object} Objeto listo para la colección OrderTracking
 */
const mapToOrderTracking = (clientType, data) => {
    
    const type = clientType.toUpperCase().trim();

    // Estructura base con valores por defecto para todos los registros
    const base = {
        store: type,
        fileReceptionDate: new Date().toISOString().split('T')[0], // YYYY-MM-DD
        status: 'INGRESADO',
        deliveryStatus: 'NO PROGRAMADO',
        validationAutomatically: false,
        dateUpdated: new Date().toLocaleString(),
        userUpdated: 'SISTEMA_MAPPER'
    };

    switch (type) {
        case 'CENCOSUD':
            return {
                ...base,
                storePurchaseOrder: data.reservationId, 
                clientIdentification: data.identification,
                clientName: data.clientName,
                address: data.address,
                phones: data.phone,
                city: data.city,
                ean: data.ean,
                codRef: data.codRef,
                reference: data.productDescription,
                quantity: data.quantity,
                saleDate: data.saleDate,
                storeNumber: data.storeId
            };

        case 'EASY':
            return {
                ...base,
                storePurchaseOrder: data.purchaseOrder,
                induselPurchaseOrder: data.workOrder, // Orden de Trabajo
                clientIdentification: data.clientIdentification,
                clientName: data.clientName,
                address: data.address,
                phones: `${data.phone || ''} ${data.mobile || ''}`.trim(),
                city: data.city,
                ean: data.ean,
                quantity: data.quantity,
                reference: data.productDescription,
                storeNumber: data.store
            };

        case 'SOELCO':
            return {
                ...base,
                storePurchaseOrder: data.purchaseOrder,
                clientIdentification: data.clientIdentification,
                clientName: data.clientName,
                address: data.address,
                phones: `${data.phone || ''} ${data.mobile || ''}`.trim(),
                city: data.city,
                ean: data.ean,
                quantity: data.quantity,
                reference: data.productDescription,
                saleDate: data.creationDate,
                cost: data.value
            };

        case 'ELECTROJAPONESA':
            return {
                ...base,
                storePurchaseOrder: data.clientOrderNumber,
                clientIdentification: data.subClientIdentification,
                clientName: data.subClientName,
                address: data.subClientAddress,
                phones: `${data.subClientPhone || ''} ${data.subClientPhone2 || ''}`.trim(),
                city: data.subClientCity,
                ean: data.ean,
                quantity: data.quantity,
                reference: data.brand,
                storeNumber: data.pointOfSale,
                saleValue: data.value,
                saleDate: data.saleDate,
            };

        case 'EXITO':
        case 'EXITO.COM':
        case 'EXITO_ONLINE':
            return {
                ...base,
                storePurchaseOrder: data.orderNumber,
                clientIdentification: data.clientIdentification,
                clientName: data.clientName,
                address: data.address,
                phones: `${data.phone || ''} ${data.phone2 || ''}`.trim(),
                city: data.city,
                ean: data.ean,
                quantity: data.quantity,
                reference: data.brand,
                storeNumber: data.store,
                saleValue: data.value,
                saleDate: data.purchaseDate,
                plu: data.plu
            };

        case 'FALABELLA':
            return {
                ...base,
                storePurchaseOrder: data.purchaseOrderNumber, // NRO_OC
                induselPurchaseOrder: data.f12Number,        // NRO_F12
                clientIdentification: data.clientIdentification || data.buyerDni,
                clientName: data.receiverName || data.buyerName,
                address: data.receiverAddress,
                phones: data.receiverPhone || data.buyerPhone,
                city: data.receiverCity,
                ean: data.upc,
                codRef: data.sku,
                reference: data.description,
                quantity: data.quantity,
                saleValue: data.value,
                storeNumber: data.storeNumber,
                finalDeliveryDate: data.deliveryDate
            };

        case 'OLIMPICA':
            return {
                ...base,
                storePurchaseOrder: data.purchaseOrder,
                induselOrder: data.sapOrder, // Referencia SAP interna
                clientIdentification: data.clientIdentification,
                clientName: data.clientName,
                address: data.address,
                phones: `${data.phone || ''} ${data.mobile || ''}`.trim(),
                city: data.city,
                ean: data.ean,
                codRef: data.reference,
                reference: data.productDescription,
                quantity: data.quantity,
                cost: data.cost,
                saleValue: data.saleValue,
                storeNumber: data.store
            };

        // ==========================================
        // --- NUEVO CASO AGREGADO: WEBORDERS ---
        // ==========================================
        case 'VENTAS_WEB':
        case 'WEB':
            return {
                ...base, // Heredamos fileReceptionDate, status, userUpdated, etc.
                store: 'E-COMMERCE', 
                clientIdentification: data.numIdentification || '',
                clientName: `${data.name || ''} ${data.lastname || ''}`.trim().toUpperCase() || 'SIN NOMBRE',
                address: data.address || '',
                phones: data.phone || '',
                
                // Identificadores de Orden
                storePurchaseOrder: data.orderId || data.numIdentification || 'SIN_OC', 
                
                // Detalle del Producto (Lectura directa de los campos que extrajimos en el DAO)
                ean: data.ean || 'SIN_EAN', 
                codRef: data.codRef || 'SIN_REF',
                quantity: data.quantity || 1,
                saleValue: data.saleValue || 0, 
                
                // Logística e Información extra
                city: data.city ? String(data.city).toUpperCase() : '',
                shippingCost: [String(data.shippingCost || 0)],
                
                status: 'INGRESO WEB',
                userUpdated: 'SYNC_WEB_DAO'
            };

        default:
            throw new Error(`[MapperError] El cliente ${clientType} no tiene un perfil de mapeo configurado.`);
    }
};

module.exports = { mapToOrderTracking };