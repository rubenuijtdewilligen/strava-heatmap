const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { parse } = require('csv-parse/sync');
const FitParser = require('fit-file-parser').default;
const { createCanvas } = require('canvas');
const proj4 = require('proj4');

const CONFIG = {
  ACTIVITIES_DIR: 'strava_export',
  ACTIVITY_TYPES: ['Run'],
  DATE_FROM: null,
  DATE_TO: null,
  HOME_LAT: null,
  HOME_LON: null,
  RADIUS_KM: 200.0,
  GPS_SPREAD_MIN_M: 200,
  METERS_PER_PIXEL: 3,
  PADDING_M: 500,
  TRACK_CLIP_RADIUS_KM: 12.0,
  BLUR_SIGMA_PX: 10,
  MAP_OPACITY: 0.85,
  AUTO_RANGE_PCT: 5,
  OUTPUT_HTML: 'outputs/heatmap.html'
};

proj4.defs('EPSG:4326', '+proj=longlat +datum=WGS84 +no_defs');
proj4.defs('EPSG:3857', '+proj=merc +a=6378137 +b=6378137 +lat_ts=0.0 +lon_0=0.0 +x_0=0.0 +y_0=0 +k=1.0 +units=m +nadgrids=@null +wktext +no_defs');

if (!fs.existsSync('cache')) fs.mkdirSync('cache');
if (!fs.existsSync('outputs')) fs.mkdirSync('outputs');

function haversineKm(lat1, lon1, lat2, lon2) {
  const R = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a = Math.sin(dLat / 2) * Math.sin(dLat / 2) + Math.cos((lat1 * Math.PI) / 180) * Math.cos((lat2 * Math.PI) / 180) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
  return R * 2 * Math.asin(Math.sqrt(a));
}

function percentile(arr, p) {
  if (arr.length === 0) return 0;
  const sorted = [...arr].sort((a, b) => a - b);
  const index = (sorted.length - 1) * (p / 100);
  const lower = Math.floor(index);
  const upper = Math.ceil(index);
  const weight = index - lower;
  if (upper >= sorted.length) return sorted[lower];
  return sorted[lower] * (1 - weight) + sorted[upper] * weight;
}

function getUtmCrs(lat, lon) {
  const zone = Math.floor((lon + 180) / 6) + 1;
  const south = lat < 0 ? ' +south' : '';
  return `+proj=utm +zone=${zone}${south} +datum=WGS84 +units=m +no_defs`;
}

function parseFitFile(fileBuffer) {
  let records = [];
  const fitParser = new FitParser({
    force: true,
    speedUnit: 'm/s',
    lengthUnit: 'm'
  });
  fitParser.parse(fileBuffer, (error, data) => {
    if (!error && data && data.records) records = data.records;
  });
  if (records.length === 0) return null;
  return records
    .filter((r) => r.position_lat !== undefined && r.position_long !== undefined)
    .map((r) => ({
      lat: r.position_lat,
      lon: r.position_long,
      speed: r.speed !== undefined ? r.speed : null,
      hr: r.heart_rate !== undefined ? r.heart_rate : null,
      alt: r.enhanced_altitude !== undefined ? r.enhanced_altitude : r.altitude !== undefined ? r.altitude : null
    }));
}

function parseGpxFile(fileText) {
  const points = [];
  const trkptRegex = /<trkpt\s+lat=["']([\d.-]+)["']\s+lon=["']([\d.-]+)["']>([\s\S]*?)<\/trkpt>/g;
  let match;
  while ((match = trkptRegex.exec(fileText)) !== null) {
    const lat = parseFloat(match[1]);
    const lon = parseFloat(match[2]);
    const innerXml = match[3];

    const eleMatch = /<ele>([\d.-]+)<\/ele>/.exec(innerXml);
    const alt = eleMatch ? parseFloat(eleMatch[1]) : null;

    const timeMatch = /<time>([\s\S]*?)<\/time>/.exec(innerXml);
    const time = timeMatch ? new Date(timeMatch[1].trim()).getTime() / 1000 : null;

    const hrMatch = /<gpxtpx:hr>(\d+)<\/gpxtpx:hr>/.exec(innerXml);
    const hr = hrMatch ? parseInt(hrMatch[1]) : null;

    points.push({ lat, lon, speed: null, hr, alt, time });
  }
  for (let i = 0; i < points.length - 1; i++) {
    const p1 = points[i],
      p2 = points[i + 1];
    if (p1.time && p2.time && p2.time > p1.time) {
      const distM = haversineKm(p1.lat, p1.lon, p2.lat, p2.lon) * 1000;
      p1.speed = distM / (p2.time - p1.time);
    }
  }
  if (points.length > 1) points[points.length - 1].speed = points[points.length - 2].speed;
  return points.length > 0 ? points : null;
}

function parseActivityFile(filePath) {
  try {
    let points = null;
    const ext = path.extname(filePath).toLowerCase();
    if (ext === '.gz') {
      const compressedData = fs.readFileSync(filePath);
      const decompressed = zlib.gunzipSync(compressedData);
      if (filePath.toLowerCase().endsWith('.fit.gz')) points = parseFitFile(decompressed);
      else if (filePath.toLowerCase().endsWith('.gpx.gz')) points = parseGpxFile(decompressed.toString('utf-8'));
    } else if (ext === '.fit') {
      points = parseFitFile(fs.readFileSync(filePath));
    } else if (ext === '.gpx') {
      points = parseGpxFile(fs.readFileSync(filePath, 'utf-8'));
    }

    if (!points || points.length === 0) return null;

    const lats = points.map((p) => p.lat);
    const lons = points.map((p) => p.lon);
    const minLat = Math.min(...lats),
      maxLat = Math.max(...lats);
    const minLon = Math.min(...lons),
      maxLon = Math.max(...lons);
    const midLat = (minLat + maxLat) / 2;

    const spreadM = Math.max((maxLat - minLat) * 111000, (maxLon - minLon) * 111000 * Math.cos((midLat * Math.PI) / 180));
    return {
      points,
      startLat: points[0].lat,
      startLon: points[0].lon,
      spreadM
    };
  } catch (e) {
    return null;
  }
}

function gaussianBlur2D(grid, width, height, sigma) {
  const blurred = Array.from({ length: height }, () => new Float32Array(width));
  const kernel = [];
  const radius = Math.ceil(sigma * 3);
  let kernelSum = 0;
  for (let i = -radius; i <= radius; i++) {
    const g = Math.exp(-(i * i) / (2 * sigma * sigma));
    kernel.push(g);
    kernelSum += g;
  }
  for (let i = 0; i < kernel.length; i++) kernel[i] /= kernelSum;

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let sum = 0;
      for (let k = -radius; k <= radius; k++) {
        const nx = Math.min(Math.max(x + k, 0), width - 1);
        sum += grid[y][nx] * kernel[k + radius];
      }
      blurred[y][x] = sum;
    }
  }
  const finalGrid = Array.from({ length: height }, () => new Float32Array(width));
  for (let x = 0; x < width; x++) {
    for (let y = 0; y < height; y++) {
      let sum = 0;
      for (let k = -radius; k <= radius; k++) {
        const ny = Math.min(Math.max(y + k, 0), height - 1);
        sum += blurred[ny][x] * kernel[k + radius];
      }
      finalGrid[y][x] = sum;
    }
  }
  return finalGrid;
}

function main() {
  console.log('Starting...');
  const csvPath = path.join(CONFIG.ACTIVITIES_DIR, 'activities.csv');
  if (!fs.existsSync(csvPath)) return console.error(`Fout: Kan ${csvPath} niet vinden.`);

  const fileContent = fs.readFileSync(csvPath, 'utf-8');
  const records = parse(fileContent, { columns: true, skip_empty_lines: true });
  let runs = records.filter((r) => CONFIG.ACTIVITY_TYPES.includes(r['Activity Type']));

  const dateFrom = CONFIG.DATE_FROM ? new Date(CONFIG.DATE_FROM) : new Date(0);
  const dateTo = CONFIG.DATE_TO ? new Date(CONFIG.DATE_TO) : new Date();
  runs = runs.filter((r) => {
    const d = new Date(r['Activity Date']);
    return d >= dateFrom && d <= dateTo;
  });

  const cachePath = 'cache/track_cache.json';
  let trackCache = fs.existsSync(cachePath) ? JSON.parse(fs.readFileSync(cachePath, 'utf-8')) : {};
  const validTracks = [];
  const startPoints = [];

  for (const run of runs) {
    const filename = run['Filename'];
    if (!filename) continue;
    let fullPath = path.join(CONFIG.ACTIVITIES_DIR, filename);
    if (!fs.existsSync(fullPath)) fullPath = path.join(CONFIG.ACTIVITIES_DIR, 'activities', path.basename(filename));
    if (!fs.existsSync(fullPath)) continue;

    let data = trackCache[filename];
    if (!data || !data.points) {
      data = parseActivityFile(fullPath);
      if (data) trackCache[filename] = data;
    }
    if (data && data.spreadM >= CONFIG.GPS_SPREAD_MIN_M) {
      validTracks.push({
        label: `${run['Activity Date']} - ${run['Activity Name']}`,
        points: data.points
      });
      startPoints.push({ lat: data.startLat, lon: data.startLon });
    }
  }
  fs.writeFileSync(cachePath, JSON.stringify(trackCache));
  console.log(`Amount of outdoor tracks with GPS loaded: ${validTracks.length}`);
  if (validTracks.length === 0) return;

  let homeLat = CONFIG.HOME_LAT,
    homeLon = CONFIG.HOME_LON;
  if (homeLat === null || homeLon === null) {
    const cells = {};
    startPoints.forEach((p) => {
      const cellKey = `${p.lat.toFixed(2)},${p.lon.toFixed(2)}`;
      cells[cellKey] = cells[cellKey] || [];
      cells[cellKey].push(p);
    });
    const bestKey = Object.keys(cells).reduce((a, b) => (cells[a].length > cells[b].length ? a : b));
    homeLat = cells[bestKey].reduce((sum, p) => sum + p.lat, 0) / cells[bestKey].length;
    homeLon = cells[bestKey].reduce((sum, p) => sum + p.lon, 0) / cells[bestKey].length;
    console.log(`Home location detected at: ${homeLat.toFixed(4)}, ${homeLon.toFixed(4)}`);
  }

  const localTracks = validTracks.filter((t) => haversineKm(homeLat, homeLon, t.points[0].lat, t.points[0].lon) <= CONFIG.RADIUS_KM);
  if (localTracks.length === 0) return;

  const utmCrs = getUtmCrs(homeLat, homeLon);
  const clipM = CONFIG.TRACK_CLIP_RADIUS_KM ? CONFIG.TRACK_CLIP_RADIUS_KM * 1000 : null;
  let wmXs = [],
    wmYs = [];

  localTracks.forEach((t) => {
    t.points.forEach((p) => {
      const utmPt = proj4('EPSG:4326', utmCrs, [p.lon, p.lat]);
      const distSq = Math.pow(utmPt[0] - proj4('EPSG:4326', utmCrs, [homeLon, homeLat])[0], 2) + Math.pow(utmPt[1] - proj4('EPSG:4326', utmCrs, [homeLon, homeLat])[1], 2);
      if (!clipM || distSq <= clipM * clipM) {
        const wmPt = proj4('EPSG:4326', 'EPSG:3857', [p.lon, p.lat]);
        wmXs.push(wmPt[0]);
        wmYs.push(wmPt[1]);
      }
    });
  });

  const xMinWm = wmXs.reduce((min, v) => (v < min ? v : min), wmXs[0]) - CONFIG.PADDING_M;
  const xMaxWm = wmXs.reduce((max, v) => (v > max ? v : max), wmXs[0]) + CONFIG.PADDING_M;
  const yMinWm = wmYs.reduce((min, v) => (v < min ? v : min), wmYs[0]) - CONFIG.PADDING_M;
  const yMaxWm = wmYs.reduce((max, v) => (v > max ? v : max), wmYs[0]) + CONFIG.PADDING_M;

  const gridW = Math.floor((xMaxWm - xMinWm) / CONFIG.METERS_PER_PIXEL) + 1;
  const gridH = Math.floor((yMaxWm - yMinWm) / CONFIG.METERS_PER_PIXEL) + 1;
  console.log(`Grid size: ${gridW} x ${gridH} px`);

  const countGrid = Array.from({ length: gridH }, () => new Float32Array(gridW));
  const speedSum = Array.from({ length: gridH }, () => new Float32Array(gridW)),
    speedN = Array.from({ length: gridH }, () => new Float32Array(gridW));
  const hrSum = Array.from({ length: gridH }, () => new Float32Array(gridW)),
    hrN = Array.from({ length: gridH }, () => new Float32Array(gridW));
  const gradSum = Array.from({ length: gridH }, () => new Float32Array(gridW)),
    gradN = Array.from({ length: gridH }, () => new Float32Array(gridW));
  const elevSum = Array.from({ length: gridH }, () => new Float32Array(gridW)),
    elevN = Array.from({ length: gridH }, () => new Float32Array(gridW));

  const allSpeeds = [],
    allHrs = [],
    allGrads = [],
    allElevs = [];

  localTracks.forEach((t) => {
    const px = [],
      py = [],
      utmX = [],
      utmY = [];
    t.points.forEach((p) => {
      const wmPt = proj4('EPSG:4326', 'EPSG:3857', [p.lon, p.lat]);
      const utmPt = proj4('EPSG:4326', utmCrs, [p.lon, p.lat]);
      px.push(Math.round((wmPt[0] - xMinWm) / CONFIG.METERS_PER_PIXEL));
      py.push(Math.round((yMaxWm - wmPt[1]) / CONFIG.METERS_PER_PIXEL));
      utmX.push(utmPt[0]);
      utmY.push(utmPt[1]);
    });

    for (let i = 0; i < t.points.length; i++) {
      if (px[i] >= 0 && px[i] < gridW && py[i] >= 0 && py[i] < gridH) countGrid[py[i]][px[i]] += 1;
    }

    for (let i = 0; i < t.points.length - 1; i++) {
      const p1 = t.points[i],
        p2 = t.points[i + 1];
      const dDist = Math.sqrt(Math.pow(utmX[i + 1] - utmX[i], 2) + Math.pow(utmY[i + 1] - utmY[i], 2));

      const segSpeed = p1.speed !== null && p2.speed !== null ? (p1.speed + p2.speed) / 2 : p1.speed || p2.speed;
      const segHr = p1.hr !== null && p2.hr !== null ? (p1.hr + p2.hr) / 2 : p1.hr || p2.hr;

      let segGrad = null,
        segElev = null;
      if (p1.alt !== null && p2.alt !== null && dDist >= 0.5) {
        segGrad = Math.abs(p2.alt - p1.alt) / dDist;
        segElev = p2.alt - p1.alt;
        allGrads.push(segGrad);
        allElevs.push(segElev);
      }
      if (segSpeed !== null) allSpeeds.push(segSpeed);
      if (segHr !== null) allHrs.push(segHr);

      const dx = px[i + 1] - px[i],
        dy = py[i + 1] - py[i];
      const steps = Math.max(Math.abs(dx), Math.abs(dy)) + 1;
      for (let s = 0; s <= steps; s++) {
        const xi = Math.round(px[i] + (s / steps) * dx);
        const yi = Math.round(py[i] + (s / steps) * dy);
        if (xi >= 0 && xi < gridW && yi >= 0 && yi < gridH) {
          if (segSpeed !== null) {
            speedSum[yi][xi] += segSpeed;
            speedN[yi][xi] += 1;
          }
          if (segHr !== null) {
            hrSum[yi][xi] += segHr;
            hrN[yi][xi] += 1;
          }
          if (segGrad !== null) {
            gradSum[yi][xi] += segGrad;
            gradN[yi][xi] += 1;
          }
          if (segElev !== null) {
            elevSum[yi][xi] += segElev;
            elevN[yi][xi] += 1;
          }
        }
      }
    }
  });

  console.log('Applying blur level to all data layers...');
  const sigma = CONFIG.BLUR_SIGMA_PX;
  const bCount = gaussianBlur2D(countGrid, gridW, gridH, sigma);
  let maxBCount = 0;
  for (let y = 0; y < gridH; y++) {
    for (let x = 0; x < gridW; x++) {
      if (bCount[y][x] > maxBCount) maxBCount = bCount[y][x];
    }
  }

  const sLo = percentile(allSpeeds, CONFIG.AUTO_RANGE_PCT),
    sHi = percentile(allSpeeds, 100 - CONFIG.AUTO_RANGE_PCT);
  const hrLo = percentile(allHrs, CONFIG.AUTO_RANGE_PCT),
    hrHi = percentile(allHrs, 100 - CONFIG.AUTO_RANGE_PCT);
  const gLo = percentile(allGrads, CONFIG.AUTO_RANGE_PCT),
    gHi = percentile(allGrads, 100 - CONFIG.AUTO_RANGE_PCT);
  const eAbsHi = Math.max(Math.abs(percentile(allElevs, CONFIG.AUTO_RANGE_PCT)), Math.abs(percentile(allElevs, 100 - CONFIG.AUTO_RANGE_PCT))) || 0.1;

  console.log('Compiling transparent map layers...');
  function createPngUri(drawCallback) {
    const canvas = createCanvas(gridW, gridH);
    const ctx = canvas.getContext('2d');
    const imgData = ctx.createImageData(gridW, gridH);
    drawCallback(imgData.data);
    ctx.putImageData(imgData, 0, 0);
    return canvas.toBuffer('image/png').toString('base64');
  }

  const layerFreqLinear = createPngUri((d) => {
    for (let y = 0; y < gridH; y++) {
      for (let x = 0; x < gridW; x++) {
        const val = bCount[y][x] / maxBCount;
        if (val > 0.01) {
          const idx = (y * gridW + x) * 4;
          d[idx] = 255;
          d[idx + 1] = Math.floor(val * 165);
          d[idx + 2] = 0;
          d[idx + 3] = Math.floor(val * 255 * CONFIG.MAP_OPACITY);
        }
      }
    }
  });

  const layerFreqLog = createPngUri((d) => {
    const maxLog = Math.log1p(maxBCount);
    for (let y = 0; y < gridH; y++) {
      for (let x = 0; x < gridW; x++) {
        const val = Math.log1p(bCount[y][x]) / maxLog;
        if (val > 0.01) {
          const idx = (y * gridW + x) * 4;
          d[idx] = 255;
          d[idx + 1] = Math.floor(val * 165);
          d[idx + 2] = 0;
          d[idx + 3] = Math.floor(val * 255 * CONFIG.MAP_OPACITY);
        }
      }
    }
  });

  const layerPace = createPngUri((d) => {
    for (let y = 0; y < gridH; y++) {
      for (let x = 0; x < gridW; x++) {
        if (speedN[y][x] > 0) {
          const norm = Math.min(Math.max((speedSum[y][x] / speedN[y][x] - sLo) / (sHi - sLo), 0), 1);
          const idx = (y * gridW + x) * 4;
          d[idx] = Math.floor((1 - norm) * 40);
          d[idx + 1] = Math.floor(norm * 130);
          d[idx + 2] = 255;
          d[idx + 3] = Math.floor(CONFIG.MAP_OPACITY * 255);
        }
      }
    }
  });

  const layerHeartRate = createPngUri((d) => {
    for (let y = 0; y < gridH; y++) {
      for (let x = 0; x < gridW; x++) {
        if (hrN[y][x] > 0) {
          const norm = Math.min(Math.max((hrSum[y][x] / hrN[y][x] - hrLo) / (hrHi - hrLo), 0), 1);
          const idx = (y * gridW + x) * 4;
          d[idx] = 234;
          d[idx + 1] = Math.floor((1 - norm) * 70);
          d[idx + 2] = Math.floor((1 - norm) * 70);
          d[idx + 3] = Math.floor(CONFIG.MAP_OPACITY * 255);
        }
      }
    }
  });

  const layerGradAbs = createPngUri((d) => {
    for (let y = 0; y < gridH; y++) {
      for (let x = 0; x < gridW; x++) {
        if (gradN[y][x] > 0) {
          const norm = Math.min(Math.max((gradSum[y][x] / gradN[y][x] - gLo) / (gHi - gLo), 0), 1);
          const idx = (y * gridW + x) * 4;
          d[idx] = 255;
          d[idx + 1] = 255;
          d[idx + 2] = 255;
          d[idx + 3] = Math.floor(norm * 255 * CONFIG.MAP_OPACITY);
        }
      }
    }
  });

  const layerGradChange = createPngUri((d) => {
    for (let y = 0; y < gridH; y++) {
      for (let x = 0; x < gridW; x++) {
        if (elevN[y][x] > 0) {
          const norm = Math.min(Math.max(elevSum[y][x] / elevN[y][x] / eAbsHi, -1), 1);
          const idx = (y * gridW + x) * 4;
          if (norm < 0) {
            d[idx] = Math.floor((1 + norm) * 30);
            d[idx + 1] = 204;
            d[idx + 2] = Math.floor((1 + norm) * 50);
          } else {
            d[idx] = 209;
            d[idx + 1] = Math.floor((1 - norm) * 55);
            d[idx + 2] = 255;
          }
          d[idx + 3] = Math.floor(CONFIG.MAP_OPACITY * 255);
        }
      }
    }
  });

  const nwGeo = proj4('EPSG:3857', 'EPSG:4326', [xMinWm, yMaxWm]),
    seGeo = proj4('EPSG:3857', 'EPSG:4326', [xMaxWm, yMinWm]);
  const bounds = [
      [seGeo[1], nwGeo[0]],
      [nwGeo[1], seGeo[0]]
    ],
    center = [(nwGeo[1] + seGeo[1]) / 2, (nwGeo[0] + seGeo[0]) / 2];

  const paceStr = (ms) => {
    if (!ms) return '--:--';
    const secs = 1000 / ms;
    return `${Math.floor(secs / 60)}:${Math.floor(secs % 60)
      .toString()
      .padStart(2, '0')}/km`;
  };

  const htmlContent = `
    <!DOCTYPE html>
    <html>
    <head>
        <title>Strava Heatmap</title>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <link rel="stylesheet" href="https://unpkg.com/leaflet@1.9.4/dist/leaflet.css" />
        <script src="https://unpkg.com/leaflet@1.9.4/dist/leaflet.js"></script>
        <style>
            html, body, #map { height: 100%; margin: 0; background: #0f0f0f; }
            .leaflet-control-layers { background: #121212 !important; color: #ddd !important; border: 1px solid #333 !important; border-radius: 8px !important; font-family: sans-serif; font-size: 12px; padding: 10px; }
            .leaflet-control-layers label { font-weight: 600; display: block; margin: 4px 0; color: #eee; }
            
            #heatmap-legend {
                position: fixed; bottom: 25px; right: 20px; z-index: 9999;
                background: rgba(15,15,15,0.92); padding: 14px 16px; border-radius: 9px;
                color: #ddd; font-family: sans-serif; font-size: 12px; min-width: 220px;
                border: 1px solid #333; box-shadow: 0 4px 12px rgba(0,0,0,0.5);
            }
            .legend-row { display: none; }
            .legend-bar { height: 10px; border-radius: 3px; margin: 5px 0; border: 1px solid rgba(255,255,255,0.1); }
            .legend-labels { display: flex; justify-content: space-between; color: #aaa; font-size: 11px; }
        </style>
    </head>
    <body>
        <div id="map"></div>
        
        <div id="heatmap-legend">
            <div id="legend-freq-linear" class="legend-row" style="display: block;">
                <div style="font-weight:600; color:#eee">Frequency (linear)</div>
                <div class="legend-bar" style="background: linear-gradient(to right, rgba(0,0,0,0), rgba(255,50,0,0.6), rgba(255,165,0,0.9), #ffffcc);"></div>
                <div class="legend-labels"><span>1 pass</span><span>Intensief</span></div>
            </div>
            <div id="legend-freq-log" class="legend-row">
                <div style="font-weight:600; color:#eee">Frequency (log)</div>
                <div class="legend-bar" style="background: linear-gradient(to right, rgba(0,0,0,0), rgba(255,50,0,0.6), rgba(255,165,0,0.9), #ffffcc);"></div>
                <div class="legend-labels"><span>1 pass</span><span>Intensief (Logaritmisch)</span></div>
            </div>
            <div id="legend-pace" class="legend-row">
                <div style="font-weight:600; color:#eee">Pace (average)</div>
                <div class="legend-bar" style="background: linear-gradient(to right, #0028a0, #0082ff, #99c7ff);"></div>
                <div class="legend-labels"><span>${paceStr(sLo)} (Rustig)</span><span>${paceStr(sHi)} (Snel)</span></div>
            </div>
            <div id="legend-hr" class="legend-row">
                <div style="font-weight:600; color:#eee">Heart rate (average)</div>
                <div class="legend-bar" style="background: linear-gradient(to right, #4a0000, #ea4747, #ffb3b3);"></div>
                <div class="legend-labels"><span>${Math.round(hrLo)} bpm</span><span>${Math.round(hrHi)} bpm</span></div>
            </div>
            <div id="legend-grad-abs" class="legend-row">
                <div style="font-weight:600; color:#eee">Gradient (absolute)</div>
                <div class="legend-bar" style="background: linear-gradient(to right, rgba(255,255,255,0.1), rgba(255,255,255,1));"></div>
                <div class="legend-labels"><span>Vlak</span><span>Steil (${(gHi * 100).toFixed(1)}%)</span></div>
            </div>
            <div id="legend-grad-change" class="legend-row">
                <div style="font-weight:600; color:#eee">Gradient (change)</div>
                <div class="legend-bar" style="background: linear-gradient(to right, #12cc32, #1f1f1f, #d137ff);"></div>
                <div class="legend-labels"><span>Dalen</span><span>Stijgen</span></div>
            </div>
        </div>

        <script>
            var map = L.map('map', { center: [${center[0]}, ${center[1]}], zoom: 14 });
            L.tileLayer('https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png', { attribution: 'CartoDB' }).addTo(map);

            var bounds = ${JSON.stringify(bounds)};
            
            var layers = {
                "Frequency (linear)": L.imageOverlay('data:image/png;base64,${layerFreqLinear}', bounds),
                "Frequency (log)": L.imageOverlay('data:image/png;base64,${layerFreqLog}', bounds),
                "Pace (average)": L.imageOverlay('data:image/png;base64,${layerPace}', bounds),
                "Heart rate (average)": L.imageOverlay('data:image/png;base64,${layerHeartRate}', bounds),
                "Gradient (absolute)": L.imageOverlay('data:image/png;base64,${layerGradAbs}', bounds),
                "Gradient (change)": L.imageOverlay('data:image/png;base64,${layerGradChange}', bounds)
            };

            layers["Frequency (linear)"].addTo(map);

            L.control.layers(layers, null, {collapsed: false}).addTo(map);

            var legendIds = {
                "Frequency (linear)": "legend-freq-linear",
                "Frequency (log)": "legend-freq-log",
                "Pace (average)": "legend-pace",
                "Heart rate (average)": "legend-hr",
                "Gradient (absolute)": "legend-grad-abs",
                "Gradient (change)": "legend-grad-change"
            };

            map.on('baselayerchange', function(e) {
                Object.keys(legendIds).forEach(function(key) {
                    document.getElementById(legendIds[key]).style.display = (key === e.name) ? "block" : "none";
                });
            });
        </script>
    </body>
    </html>`;

  fs.writeFileSync(CONFIG.OUTPUT_HTML, htmlContent);
  console.log(`Done! All 6 layers generated in: ${CONFIG.OUTPUT_HTML}`);
}

main();
