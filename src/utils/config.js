const path = require('path');
const data = require('dotenv').config({
    path: path.resolve(__dirname, `../../environments/.env.${process.env.NODE_ENV}`)
});

module.exports = {
    PORT: data.parsed.PORT,
    API: data.parsed.ROOT_API,
    ENVIROMENT: data.parsed.ENVIROMENT,
    ROOT_API: data.parsed.ROOT_API,
    MONGO_URL: data.parsed.MONGO_URL,
    JWT_SECRET: data.parsed.JWT_SECRET,
    PRODUCTION_EMAIL_RECIPIENT: data.parsed.PRODUCTION_EMAIL_RECIPIENT,
    PRODUCTION_EMAIL_ASSEMBLY: data.parsed.PRODUCTION_EMAIL_ASSEMBLY,
    MAIL_USER: data.parsed.MAIL_USER,
    MAIL_PASS: data.parsed.MAIL_PASS,
    MAIL_HOST: data.parsed.MAIL_HOST,
    MAIL_PORT: data.parsed.MAIL_PORT,
    MAIL_SENDER_NAME: data.parsed.MAIL_SENDER_NAME
}