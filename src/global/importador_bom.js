const fs = require('fs');
const csv = require('csv-parser');

// Las 5 referencias seleccionadas para el piloto
const referenciasPiloto = ['01164', '02104', '03346', '00005', '03828'];
const resultadosMongoDB = [];

// Función principal para procesar un archivo CSV
function procesarReferencia(codigoReferencia) {
    return new Promise((resolve, reject) => {
        const filepath = `./Portafolio 2026_archivo 1.xlsx - ${codigoReferencia}.csv`;
        const operaciones = [];
        let pilaJerarquia = []; 

        fs.createReadStream(filepath)
            // Nos saltamos las primeras 5 líneas de encabezado inútil
            .pipe(csv({ skipLines: 5, headers: ['I', 'Producto', 'Nombre', 'Cantidad Base', 'Cantidad Requerida', 'Tiempo MO', 'Ult.Precio Compra', 'UN', 'BO', 'Nombre Bodega', 'No.Piezas'] }))
            .on('data', (row) => {
                if (!row.Nombre || !row.BO) return; // Ignorar filas vacías

                // Extraer el nivel numérico del inicio del string Nombre (ej. "  1 ENSAMBLE...")
                const matchNivel = row.Nombre.match(/(\d+)/);
                if (!matchNivel) return;
                
                const nivelActual = parseInt(matchNivel[0], 10);
                const nodoId = row.BO.trim();
                const tiempoMO = parseFloat(row['Tiempo MO']) || 0;

                const operacionActual = {
                    nodo_id: nodoId,
                    nivel_bom: nivelActual,
                    nombre_operacion: row.Nombre.replace(/^\s*\d+\s*/, '').trim(),
                    subarea: row['Nombre Bodega'] ? row['Nombre Bodega'].trim() : 'Desconocida',
                    tiempo_estandar_unitario: tiempoMO,
                    nodos_dependientes_paralelos: [], // Nodos que le entregan a este
                    siguiente_nodo: null // A quién le entrega este nodo
                };

                // Lógica de Pila para establecer relaciones Padre-Hijo (Top-Down temporal para armar el grafo)
                // Si el nivel actual es menor o igual al último en la pila, sacamos elementos hasta encontrar a su padre
                while (pilaJerarquia.length > 0 && pilaJerarquia[pilaJerarquia.length - 1].nivel_bom >= nivelActual) {
                    pilaJerarquia.pop();
                }

                if (pilaJerarquia.length > 0) {
                    const nodoPadre = pilaJerarquia[pilaJerarquia.length - 1];
                    operacionActual.siguiente_nodo = nodoPadre.nodo_id;
                    
                    // Aseguramos no duplicar dependencias si varias piezas vienen de la misma subárea
                    if (!nodoPadre.nodos_dependientes_paralelos.includes(nodoId)) {
                        nodoPadre.nodos_dependientes_paralelos.push(nodoId);
                    }
                }

                pilaJerarquia.push(operacionActual);
                
                // Solo agregamos la operación a la lista final si aporta un nodo de ruta (evita duplicar procesos de la misma bodega)
                const existe = operaciones.find(op => op.nodo_id === nodoId && op.nivel_bom === nivelActual);
                if(!existe){
                   operaciones.push(operacionActual);
                }
            })
            .on('end', () => {
                // Estructurar el documento JSON final para MongoDB
                const documentoMongo = {
                    ean_interno: codigoReferencia,
                    estado_piloto: "ACTIVO",
                    ruta_procesos: operaciones.reverse() // Invertimos para que los niveles profundos (ej. 4) queden de primeros
                };
                resultadosMongoDB.push(documentoMongo);
                resolve();
            })
            .on('error', reject);
    });
}

// Ejecutar el procesamiento de todas las referencias
async function iniciarImportacion() {
    console.log("Iniciando extracción de matrices BOM para Indusel...");
    for (const ref of referenciasPiloto) {
        try {
            await procesarReferencia(ref);
            console.log(`[OK] Referencia ${ref} procesada correctamente.`);
        } catch (error) {
            console.log(`[ERROR] No se pudo procesar la referencia ${ref}:`, error.message);
        }
    }
    
    // Guardar el resultado en un archivo JSON local para revisarlo antes de subir a Mongo
    fs.writeFileSync('./coleccion_referencias_piloto.json', JSON.stringify(resultadosMongoDB, null, 2));
    console.log("\nProceso terminado. Archivo 'coleccion_referencias_piloto.json' generado con éxito.");
}

iniciarImportacion();