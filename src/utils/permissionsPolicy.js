// Permissions-Policy do site. A localização só é liberada (para a própria origem) em /rio,
// usada pelo mapa "A enchente chega na minha casa?". No resto do site continua desligada.
const permissionsPolicy = (reqPath) => {
    const geolocation = /^\/rio\/?$/i.test(reqPath) ? 'self' : '';
    return `fullscreen=(self "*"), accelerometer=(), camera=(), geolocation=(${geolocation}), gyroscope=(), magnetometer=(), microphone=(), payment=(), usb=()`;
};

module.exports = { permissionsPolicy };
