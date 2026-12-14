// Genera las variantes web del logo oficial y los íconos de la PWA a partir de
// frontend/branding/logo-cona.png (logo oficial con fondo blanco; no se publica).
//
//   npm --prefix frontend run icons
//
// Salidas:
//   public/brand/logo-completo.png     logo con "IPS cona", línea y lema (login)
//   public/brand/logo-marca.png        "IPS cona" + diente, sin lema (barra lateral)
//   public/brand/isotipo.png           solo el diente (encabezado compacto)
//   public/favicon.png, public/icons/*     favicon e íconos de instalación
import sharp from 'sharp';
import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const SRC = fileURLToPath(new URL('../branding/logo-cona.png', import.meta.url));
const out = (p) => fileURLToPath(new URL(`../public/${p}`, import.meta.url));
mkdirSync(out('brand'), { recursive: true });
mkdirSync(out('icons'), { recursive: true });

// Regiones del original (1024×768 px, fondo blanco). Composición del logo:
//   "IPS" rojo y "cona" negro a la izquierda, línea roja y lema debajo
//   (x < 600, y ≥ 535) y el diente azul con sombra roja a la derecha.
const COMPLETO = { left: 40, top: 260, width: 980, height: 350 };
const DIENTE = { left: 535, top: 265, width: 480, height: 345 };
const PIE = { x: 600, y: 535 }; // línea roja y lema: a la izquierda de x y bajo y

const saturacion = (r, g, b) => Math.max(r, g, b) - Math.min(r, g, b);

// El diente comparte filas con la "a" de "cona": se conservan solo sus colores
// (azul y rojo); lo neutro (texto negro, fondo blanco) queda transparente.
async function isotipo() {
  const { data, info } = await sharp(SRC).extract(DIENTE).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  for (let y = 0; y < info.height; y++) {
    for (let x = 0; x < info.width; x++) {
      const i = (y * info.width + x) * 4;
      const gx = DIENTE.left + x;
      const gy = DIENTE.top + y;
      if (saturacion(data[i], data[i + 1], data[i + 2]) < 45) data[i + 3] = 0;
      else if (gx < PIE.x && gy >= PIE.y) data[i + 3] = 0; // extremo de la línea roja
    }
  }
  return sharp(data, { raw: info }).trim().png().toBuffer();
}

// Recorte del logo; sin pie = sin línea ni lema (ilegibles a tamaño de barra lateral).
async function recorte({ pie }) {
  const { data, info } = await sharp(SRC).extract(COMPLETO).raw().toBuffer({ resolveWithObject: true });
  if (!pie) {
    for (let y = 0; y < info.height; y++) {
      for (let x = 0; x < info.width; x++) {
        if (COMPLETO.left + x < PIE.x && COMPLETO.top + y >= PIE.y) {
          const i = (y * info.width + x) * info.channels;
          data[i] = data[i + 1] = data[i + 2] = 255;
        }
      }
    }
  }
  return sharp(data, { raw: info }).png().toBuffer();
}

async function variante(buffer, name, width) {
  // sharp aplica trim antes que extract en un mismo pipeline: el recorte llega ya hecho.
  const info = await sharp(buffer)
    .trim({ threshold: 20 })
    .resize({ width, withoutEnlargement: true })
    .png({ compressionLevel: 9, palette: true, quality: 90 })
    .toFile(out(`brand/${name}.png`));
  console.log(`brand/${name}.png ${info.width}×${info.height}`);
}

// Ícono cuadrado: isotipo centrado sobre blanco con margen (padding = fracción del lado).
async function icono(diente, size, padding, file, background = '#ffffff') {
  const inner = Math.round(size * (1 - padding * 2));
  const img = await sharp(diente).resize({ width: inner, height: inner, fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } }).toBuffer();
  await sharp({ create: { width: size, height: size, channels: 4, background } })
    .composite([{ input: img, gravity: 'center' }])
    .png({ compressionLevel: 9 })
    .toFile(out(file));
  console.log(file);
}

await variante(await recorte({ pie: true }), 'logo-completo', 960);
await variante(await recorte({ pie: false }), 'logo-marca', 640);
const diente = await isotipo();
await sharp(diente).resize({ width: 256 }).png({ compressionLevel: 9, palette: true, quality: 90 }).toFile(out('brand/isotipo.png'));
console.log('brand/isotipo.png');

await icono(diente, 192, 0.1, 'icons/icon-192.png');
await icono(diente, 512, 0.1, 'icons/icon-512.png');
await icono(diente, 512, 0.2, 'icons/maskable-512.png'); // zona segura de íconos "maskable"
await icono(diente, 180, 0.12, 'icons/apple-touch-icon-180.png');
// Favicon: diente dentro de un círculo blanco, con las esquinas transparentes
// (se ve igual en pestañas claras y oscuras).
{
  const size = 64;
  const inner = Math.round(size * 0.66); // el diente cabe dentro del círculo
  const img = await sharp(diente).resize({ width: inner, height: inner, fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } }).toBuffer();
  const circulo = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}"><circle cx="${size / 2}" cy="${size / 2}" r="${size / 2}" fill="#ffffff"/></svg>`);
  await sharp(circulo).composite([{ input: img, gravity: 'center' }]).png({ compressionLevel: 9 }).toFile(out('favicon.png'));
  console.log('favicon.png');
}
