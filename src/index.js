// src/index.js
const express = require('express');
const cors = require('cors');
const env = require('./utils/config');
const { dbConn } = require('./db/server');

const app = express();
app.set('trust proxy', 1);

const version = env.ROOT_API;   // /api/v1
const port = env.PORT;          // 3016

// Conexion a la base de datos (MongoDB)
dbConn();

const corsOptions = {
    origin: [
        'http://localhost:4200',   // Angular dev
        'http://localhost:3016',
        'http://127.0.0.1:3016',
    ],
    methods: ['GET', 'POST', 'OPTIONS', 'PATCH', 'PUT', 'DELETE'],
    allowedHeaders: ['x-token', 'Origin', 'X-Requested-With', 'Content-Type', 'Accept', 'Authorization'],
    credentials: true,
    exposedHeaders: ['x-token'],
};
app.use(cors(corsOptions));

app.use(express.urlencoded({ extended: true }));
app.use(express.json({ limit: '50mb' })); // BOMs grandes pueden generar payloads amplios

// Healthcheck simple
app.get(`${version}/health`, (req, res) => res.json({ ok: true, msg: 'ProtoIndusel API up', env: env.ENVIROMENT }));

// Modulo de procesos (estructuras BOM + ordenes de produccion)
app.use(`${version}/process`, require('./process/routes'));

app.listen(port, () => {
    console.log(`${env.ENVIROMENT} escuchando en puerto ${port} (base ${version})`);
});
