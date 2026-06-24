// test-date-logic.js (AJUSTADO)

const { dbConn } = require('../db/server');
const { resetLabelCounters } = require('./automaticTask');

// 1. CARGAR ENTORNO: Carga el dotenv.
// Asumo que tu archivo .env.dev está en la raíz/environments, así que la ruta desde src/utils es:
require('dotenv').config({ path: '../environments/.env.dev' }); 



async function runSimulation() {
    console.log('--- 🧪 SIMULACIÓN DE TAREA AUTOMÁTICA (Reseteo) ---');

    // CONEXIÓN A DB (Paso requerido)
    console.log('🔌 Conectando a la base de datos...');
    try {
        await dbConn(); 
        console.log('✅ Base de datos conectada.');
    } catch (error) {
        // Mostrar error de conexión si ocurre
        console.error('❌ ERROR AL CONECTAR A LA DB.', error.message);
        process.exit(1); 
    }

    console.log('\n⏳ Ejecutando la tarea resetLabelCounters...');
    try {
        // La tarea que queremos probar
        await resetLabelCounters();
        
        console.log('✨ Simulación completada. Revisa tus logs y la base de datos.');
    } catch (error) {
        console.error('❌ ERROR DURANTE EL RESETEO:', error);
        process.exit(1);
    }
    
    process.exit(0);
}

runSimulation().catch(error => {
    console.error('❌ Error fatal durante la simulación:', error);
    process.exit(1);
});