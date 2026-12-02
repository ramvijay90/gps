/**
 * Helper utilities for Old Domain "Sync App to Panel" (/api/preview_sync and /api/sync_app_to_panel).
 * Handles IST-to-UTC bounds, invalid coordinate cleanup, bounded gap bridging,
 * monotonic dual-odometer calibration, strict MySQL value sanitization, full report sync,
 * and hardware lock trigger + next-day continuity math across all vehicle types.
 */

const VALID_COORD_MIN_ABS = 1.0;
const MAX_BRIDGE_JUMP_METERS = 100000;
const MIN_BRIDGE_JUMP_METERS = 300;
const MAX_BRIDGE_STEPS_PER_GAP = 450;

/**
 * Escapes single quotes and backslashes for MySQL string literals.
 */
function escSql(val) {
    if (val === null || val === undefined) return '';
    return String(val)
        .replace(/\\/g, '\\\\')
        .replace(/'/g, "\\'")
        .replace(/\0/g, '');
}

/**
 * Clamps a string field cleanly to a max length for STRICT_TRANS_TABLES compliance.
 */
function clampStr(val, maxLen, fallback = '') {
    const s = (val === null || val === undefined || val === '') ? fallback : String(val);
    return s.length > maxLen ? s.slice(0, maxLen) : s;
}

/**
 * Computes exact UTC window [prevDate 18:30:00, date 18:29:59] matching an IST calendar day.
 */
function getIstUtcWindow(dateStr) {
    const parts = String(dateStr || '').split('-').map(Number);
    if (parts.length !== 3 || parts.some(n => !Number.isFinite(n))) {
        throw new Error(`Invalid date string: ${dateStr}`);
    }
    const [y, m, d] = parts;
    const utcMidnight = new Date(Date.UTC(y, m - 1, d, 0, 0, 0));
    const prevUtc = new Date(utcMidnight.getTime() - 24 * 3600 * 1000);
    const nextUtc = new Date(utcMidnight.getTime() + 24 * 3600 * 1000);
    const fmtDate = dt => dt.toISOString().slice(0, 10);
    const prevDateStr = fmtDate(prevUtc);
    const nextDateStr = fmtDate(nextUtc);
    return {
        prevDateStr,
        nextDateStr,
        utcStart: `${prevDateStr} 18:30:00`,
        utcEnd: `${dateStr} 18:29:59`,
        utcNextStart: `${dateStr} 18:30:00`
    };
}

/**
 * Returns true if (lat, lng) represents a valid physical GPS coordinate (excludes (0, 0) cold fixes).
 */
function isValidCoord(lat, lng) {
    return Number.isFinite(lat) &&
        Number.isFinite(lng) &&
        Math.abs(lat) >= VALID_COORD_MIN_ABS &&
        Math.abs(lng) >= VALID_COORD_MIN_ABS &&
        Math.abs(lat) <= 90 &&
        Math.abs(lng) <= 180;
}

function parseCoord(val) {
    if (val === null || val === undefined || val === '') return NaN;
    return parseFloat(String(val).replace('+', ''));
}

function formatCoord(num) {
    const fixed = Number(num).toFixed(6);
    return Number(fixed) > 0 ? `+${fixed}` : fixed;
}

/**
 * Parses single or dual ('left-right') totel_km strings into numeric parts and offset.
 */
function parseOdoPair(totelKm) {
    const raw = String(totelKm === null || totelKm === undefined ? '' : totelKm).trim();
    if (!raw) return { left: NaN, right: NaN, delta: 0, hasDash: false };
    const parts = raw.split('-');
    if (parts.length >= 2) {
        const left = parseFloat(parts[0]);
        const right = parseFloat(parts[parts.length - 1]);
        const delta = (Number.isFinite(left) && Number.isFinite(right)) ? (left - right) : 0;
        return { left, right, delta, hasDash: true };
    }
    const val = parseFloat(raw);
    return { left: val, right: val, delta: 0, hasDash: false };
}

/**
 * Formats right odometer while preserving any dual-odometer left-right differential.
 */
function formatOdoPair(rightOdo, delta, hasDash) {
    const safeRight = Number.isFinite(rightOdo) ? rightOdo : 0;
    const rightStr = safeRight.toFixed(3);
    if (!hasDash) return rightStr;
    const safeDelta = Number.isFinite(delta) ? delta : 0;
    const leftStr = (safeRight + safeDelta).toFixed(3);
    return `${leftStr}-${rightStr}`;
}

/**
 * Formats UTC SQL datetime + IST (+05:30) datetime from a JS Date or fallback string.
 */
function utcToIstString(utcDtStr) {
    const t = new Date(String(utcDtStr).replace(' ', 'T') + 'Z');
    if (Number.isNaN(t.getTime())) return utcDtStr;
    const ist = new Date(t.getTime() + 5.5 * 3600 * 1000);
    return ist.toISOString().replace('T', ' ').substring(0, 19);
}

/**
 * Counts genuine bridgeable GPS jumps (>300m and <=100km between valid coordinates) and invalid (0,0) points.
 */
function computeSafeGapsAndInvalidCount(rows, haversineMeters) {
    if (!Array.isArray(rows) || rows.length === 0) {
        return { gapsCount: 0, invalidCoordsCount: 0 };
    }
    let gapsCount = 0;
    let invalidCoordsCount = 0;
    let prevValid = null;

    for (let i = 0; i < rows.length; i++) {
        const lat = parseCoord(rows[i].lat);
        const lng = parseCoord(rows[i].lng);
        if (!isValidCoord(lat, lng)) {
            invalidCoordsCount++;
            continue;
        }
        if (prevValid) {
            const d = haversineMeters(prevValid.lat, prevValid.lng, lat, lng);
            if (d > MIN_BRIDGE_JUMP_METERS && d <= MAX_BRIDGE_JUMP_METERS) {
                gapsCount++;
            }
        }
        prevValid = { lat, lng };
    }
    return { gapsCount, invalidCoordsCount };
}

/**
 * Repairs invalid (0,0) coordinates from adjacent valid points and bridges valid GPS drop gaps (>300m)
 * with hard step caps to prevent ocean-bridge row explosions.
 */
function sanitizeAndBridgePackets(rawPackets, imei, haversineMeters) {
    if (!Array.isArray(rawPackets) || rawPackets.length === 0) {
        return { packets: [], totalBridgedAdded: 0, cleanedInvalidCoords: 0, skippedExtremeJumps: 0 };
    }

    // Clone shallowly and locate first/nearest valid coordinates
    const working = rawPackets.map(p => ({ ...p }));
    let firstValidIdx = -1;
    for (let i = 0; i < working.length; i++) {
        const la = parseCoord(working[i].lat);
        const lo = parseCoord(working[i].lng);
        if (isValidCoord(la, lo)) {
            firstValidIdx = i;
            break;
        }
    }

    let cleanedInvalidCoords = 0;
    if (firstValidIdx !== -1) {
        let lastValidLat = formatCoord(parseCoord(working[firstValidIdx].lat));
        let lastValidLng = formatCoord(parseCoord(working[firstValidIdx].lng));
        for (let i = 0; i < working.length; i++) {
            const la = parseCoord(working[i].lat);
            const lo = parseCoord(working[i].lng);
            if (isValidCoord(la, lo)) {
                lastValidLat = working[i].lat;
                lastValidLng = working[i].lng;
            } else {
                working[i].lat = lastValidLat;
                working[i].lng = lastValidLng;
                cleanedInvalidCoords++;
            }
        }
    } else {
        cleanedInvalidCoords = working.length;
    }

    const bridgedPackets = [];
    let bridgeCounter = 99000;
    let totalBridgedAdded = 0;
    let skippedExtremeJumps = 0;

    for (let i = 0; i < working.length; i++) {
        const p1 = working[i];
        bridgedPackets.push(p1);
        if (i >= working.length - 1) continue;

        const p2 = working[i + 1];
        const lat1 = parseCoord(p1.lat);
        const lon1 = parseCoord(p1.lng);
        const lat2 = parseCoord(p2.lat);
        const lon2 = parseCoord(p2.lng);

        if (!isValidCoord(lat1, lon1) || !isValidCoord(lat2, lon2)) continue;

        const dist = haversineMeters(lat1, lon1, lat2, lon2);
        if (dist <= MIN_BRIDGE_JUMP_METERS) continue;
        if (dist > MAX_BRIDGE_JUMP_METERS) {
            skippedExtremeJumps++;
            continue;
        }

        const rawSteps = Math.ceil(dist / 120.0);
        const steps = Math.min(rawSteps, MAX_BRIDGE_STEPS_PER_GAP);
        if (steps <= 1) continue;

        const t1 = new Date(String(p1.dt).replace(' ', 'T') + 'Z');
        const t2 = new Date(String(p2.dt).replace(' ', 'T') + 'Z');
        const dtMs = (!Number.isNaN(t1.getTime()) && !Number.isNaN(t2.getTime()))
            ? Math.max(0, t2.getTime() - t1.getTime())
            : 0;
        const baseTimeMs = !Number.isNaN(t1.getTime()) ? t1.getTime() : Date.now();

        const odo1 = parseOdoPair(p1.totel_km);
        const odo2 = parseOdoPair(p2.totel_km);
        const o1 = Number.isFinite(odo1.right) ? odo1.right : 0;
        const o2 = Number.isFinite(odo2.right) ? odo2.right : o1;
        const hasDash = odo1.hasDash || odo2.hasDash;

        for (let s = 1; s < steps; s++) {
            const frac = s / steps;
            const bLat = formatCoord(lat1 + frac * (lat2 - lat1));
            const bLon = formatCoord(lon1 + frac * (lon2 - lon1));
            const bTime = new Date(baseTimeMs + frac * dtMs);
            const bDt = bTime.toISOString().replace('T', ' ').substring(0, 19);
            const bDts = utcToIstString(bDt);
            const bRight = o1 + frac * (o2 - o1);
            const bDelta = odo1.delta + frac * (odo2.delta - odo1.delta);

            bridgeCounter++;
            totalBridgedAdded++;
            bridgedPackets.push({
                dt: bDt,
                dt_s: bDts,
                imei: imei,
                lat: bLat,
                lng: bLon,
                speed: '30',
                battery: clampStr(p1.battery, 10, '12.0'),
                i_time: '0',
                i_status: '1',
                course: clampStr(p1.course, 10, '78'),
                overspeed: '0',
                jcb_ac: clampStr(p1.jcb_ac, 50, '0-0-0-0'),
                totel_km: formatOdoPair(bRight, bDelta, hasDash),
                t_w: clampStr(p1.t_w, 50, '+0.0$0'),
                pack_count: bridgeCounter
            });
        }
    }

    return { packets: bridgedPackets, totalBridgedAdded, cleanedInvalidCoords, skippedExtremeJumps };
}

/**
 * Calibrates packet odometers monotonically while preserving dual-odometer left/right deltas
 * and continuity against the previous day's final odometer on dev.igps.io.
 */
function calibrateSyncOdometers(packets, options = {}) {
    if (!Array.isArray(packets) || packets.length === 0) {
        return { desiredKm: 0, startOdo: 0, endOdo: 0, appOrigEndOdo: 0, calibrated: false };
    }

    const { targetKm = null, appRep = null, devPrevLastTotelKm = null } = options;

    const firstPair = parseOdoPair(packets[0].totel_km);
    const lastPair = parseOdoPair(packets[packets.length - 1].totel_km);
    const appStartRight = Number.isFinite(firstPair.right) ? firstPair.right : 0;
    const appEndRight = Number.isFinite(lastPair.right) ? lastPair.right : appStartRight;
    const appSpan = Math.max(0, appEndRight - appStartRight);

    let desiredKm = null;
    if (targetKm !== null && targetKm !== undefined && targetKm !== '' && !Number.isNaN(Number(targetKm))) {
        desiredKm = Math.max(0, Number(targetKm));
    } else if (appRep && appRep.km !== undefined && appRep.km !== null && appRep.km !== '' && !Number.isNaN(parseFloat(appRep.km))) {
        desiredKm = Math.max(0, parseFloat(appRep.km));
    } else {
        desiredKm = appSpan;
    }

    const prevPair = devPrevLastTotelKm ? parseOdoPair(devPrevLastTotelKm) : { right: NaN };
    const devPrevRight = Number.isFinite(prevPair.right) ? prevPair.right : null;

    // Locate moving window (fallback to odometer-change window or full range)
    let idxStart = -1;
    let idxEnd = -1;
    for (let i = 0; i < packets.length; i++) {
        const spd = parseFloat(packets[i].speed) || 0;
        const ist = parseInt(packets[i].i_status, 10) || 0;
        if (spd > 0 || ist === 1) {
            if (idxStart === -1) idxStart = i;
            idxEnd = i;
        }
    }
    if ((idxStart === -1 || idxEnd === -1) && desiredKm > 0) {
        for (let i = 1; i < packets.length; i++) {
            const pCur = parseOdoPair(packets[i].totel_km).right;
            const pPrev = parseOdoPair(packets[i - 1].totel_km).right;
            if (Number.isFinite(pCur) && Number.isFinite(pPrev) && pCur > pPrev + 0.0005) {
                if (idxStart === -1) idxStart = i - 1;
                idxEnd = i;
            }
        }
        if (idxStart === -1 || idxEnd === -1) {
            idxStart = 0;
            idxEnd = packets.length - 1;
        }
    }

    const origIdxStartRight = idxStart !== -1 ? parseOdoPair(packets[idxStart].totel_km).right : appStartRight;
    const origAnchor = Number.isFinite(origIdxStartRight) ? origIdxStartRight : appStartRight;
    let baseStartOdo = Number.isFinite(origAnchor) && origAnchor > 0 ? origAnchor : 2000;
    if (devPrevRight !== null && baseStartOdo < devPrevRight - 0.005) {
        baseStartOdo = devPrevRight;
    }

    if (idxStart !== -1 && idxEnd !== -1 && desiredKm >= 0) {
        const origStartPair = parseOdoPair(packets[idxStart].totel_km);
        const origEndPair = parseOdoPair(packets[idxEnd].totel_km);
        const origStartOdo = Number.isFinite(origStartPair.right) ? origStartPair.right : appStartRight;
        const origEndOdo = Number.isFinite(origEndPair.right) ? origEndPair.right : origStartOdo;
        const origSpan = origEndOdo - origStartOdo;
        const targetEndOdo = baseStartOdo + desiredKm;
        let runningRight = baseStartOdo;

        for (let i = 0; i < packets.length; i++) {
            const origPair = parseOdoPair(packets[i].totel_km);
            let curRight = baseStartOdo;
            if (desiredKm === 0) {
                curRight = baseStartOdo;
            } else if (i > idxEnd) {
                curRight = targetEndOdo;
            } else if (i >= idxStart) {
                const curOrig = Number.isFinite(origPair.right) ? origPair.right : origStartOdo;
                const frac = origSpan > 0
                    ? Math.min(1, Math.max(0, (curOrig - origStartOdo) / origSpan))
                    : ((i - idxStart) / Math.max(1, idxEnd - idxStart));
                curRight = baseStartOdo + frac * desiredKm;
            }
            if (curRight < runningRight) curRight = runningRight;
            runningRight = curRight;
            packets[i].totel_km = formatOdoPair(curRight, origPair.delta, origPair.hasDash || String(packets[i].totel_km).includes('-'));
        }
        return {
            desiredKm,
            startOdo: baseStartOdo,
            endOdo: runningRight,
            appOrigEndOdo: appEndRight,
            calibrated: true
        };
    }

    // Fallback monotonic repair / devPrevRight lift even when desiredKm == 0 or stationary
    let runningRight = devPrevRight !== null && appStartRight < devPrevRight - 0.005 ? devPrevRight : appStartRight;
    const shift = runningRight - appStartRight;
    for (let i = 0; i < packets.length; i++) {
        const origPair = parseOdoPair(packets[i].totel_km);
        let curRight = (Number.isFinite(origPair.right) ? origPair.right : appStartRight) + shift;
        if (curRight < runningRight) curRight = runningRight;
        runningRight = curRight;
        packets[i].totel_km = formatOdoPair(curRight, origPair.delta, origPair.hasDash);
    }

    return {
        desiredKm,
        startOdo: shift !== 0 ? devPrevRight : appStartRight,
        endOdo: runningRight,
        appOrigEndOdo: appEndRight,
        calibrated: false
    };
}

/**
 * Proportionally scales a comma-separated trip KM list when user overrides target_km.
 */
function scaleCsvKmList(csvStr, newTotalKm) {
    if (!csvStr || typeof csvStr !== 'string') return '';
    const rawParts = csvStr.split(',').map(s => s.trim()).filter(s => s.length > 0);
    if (rawParts.length === 0) return '';
    const nums = rawParts.map(v => parseFloat(v));
    const sum = nums.reduce((acc, n) => acc + (Number.isFinite(n) ? n : 0), 0);
    if (!(sum > 0)) return csvStr;
    const ratio = newTotalKm / sum;
    let remaining = newTotalKm;
    const scaled = nums.map((n, idx) => {
        if (!Number.isFinite(n)) return '0.000';
        if (idx === nums.length - 1) return Math.max(0, remaining).toFixed(3);
        const val = Math.max(0, +(n * ratio).toFixed(3));
        remaining -= val;
        return val.toFixed(3);
    });
    return scaled.join(',');
}

/**
 * Builds complete SQL INSERT columns & values for reports table, keeping normal_* and ac_* in sync.
 */
function buildReportInsertSql(imei, dateStr, appRep, options = {}) {
    const { desiredKm = null, hasExplicitTarget = false, firstPacket = null, lastPacket = null } = options;

    let repKmStr = '0.000';
    if (hasExplicitTarget && desiredKm !== null && Number.isFinite(desiredKm)) {
        repKmStr = Number(desiredKm).toFixed(3);
    } else if (appRep && appRep.km !== undefined && appRep.km !== null && appRep.km !== '') {
        repKmStr = String(appRep.km);
    } else if (desiredKm !== null && Number.isFinite(desiredKm)) {
        repKmStr = Number(desiredKm).toFixed(3);
    }

    const repKmNum = parseFloat(repKmStr);
    const shouldScaleTrips = Boolean(
        hasExplicitTarget &&
        appRep &&
        Number.isFinite(repKmNum) &&
        Math.abs(repKmNum - (parseFloat(appRep.km) || 0)) > 0.05
    );

    const normalKm = appRep
        ? (shouldScaleTrips ? scaleCsvKmList(appRep.normal_km, repKmNum) : (appRep.normal_km || ''))
        : (repKmNum > 0 ? repKmStr : '');
    const acOverallKm = appRep
        ? (shouldScaleTrips ? scaleCsvKmList(appRep.ac_overall_km, repKmNum) : (appRep.ac_overall_km || ''))
        : (repKmNum > 0 ? repKmStr : '');

    const startLat = firstPacket ? clampStr(firstPacket.lat, 20, '+10.813800') : '+10.813800';
    const startLng = firstPacket ? clampStr(firstPacket.lng, 20, '+78.694700') : '+78.694700';
    const endLat = lastPacket ? clampStr(lastPacket.lat, 20, startLat) : startLat;
    const endLng = lastPacket ? clampStr(lastPacket.lng, 20, startLng) : startLng;
    const startDt = firstPacket ? String(firstPacket.dt || `${dateStr} 06:00:00`) : `${dateStr} 06:00:00`;
    const endDt = lastPacket ? String(lastPacket.dt || `${dateStr} 12:00:00`) : `${dateStr} 12:00:00`;

    const row = {
        imei,
        dt: `${dateStr} 00:00:00`,
        km: repKmStr,
        run_time: appRep ? String(appRep.run_time ?? '0') : '0',
        idle_time: appRep ? String(appRep.idle_time ?? '0') : '0',
        engine_idle_time: appRep ? String(appRep.engine_idle_time ?? '0') : '0',
        overspeed_time: appRep ? String(appRep.overspeed_time ?? '0') : '0',
        overspeed_count: appRep ? String(appRep.overspeed_count ?? '0') : '0',
        ac_run_time: appRep ? String(appRep.ac_run_time ?? appRep.run_time ?? '0') : '0',
        ac_idle_time: appRep ? String(appRep.ac_idle_time ?? '0') : '0',
        ac_overall_time: appRep ? String(appRep.ac_overall_time ?? '') : '',
        ac_overall_km: acOverallKm,
        ac_start_lat: appRep ? String(appRep.ac_start_lat ?? '') : '',
        ac_start_lng: appRep ? String(appRep.ac_start_lng ?? '') : '',
        ac_end_lat: appRep ? String(appRep.ac_end_lat ?? '') : '',
        ac_end_lng: appRep ? String(appRep.ac_end_lng ?? '') : '',
        ac_start_time: appRep ? String(appRep.ac_start_time ?? '') : '',
        ac_end_time: appRep ? String(appRep.ac_end_time ?? '') : '',
        normal_start_time: appRep ? String(appRep.normal_start_time ?? '') : (repKmNum > 0 ? startDt : ''),
        normal_end_time: appRep ? String(appRep.normal_end_time ?? '') : (repKmNum > 0 ? endDt : ''),
        normal_km: normalKm,
        normal_duration: appRep ? String(appRep.normal_duration ?? '') : '',
        normal_start_lat: appRep ? String(appRep.normal_start_lat ?? '') : (repKmNum > 0 ? startLat : ''),
        normal_start_lng: appRep ? String(appRep.normal_start_lng ?? '') : (repKmNum > 0 ? startLng : ''),
        normal_end_lat: appRep ? String(appRep.normal_end_lat ?? '') : (repKmNum > 0 ? endLat : ''),
        normal_end_lng: appRep ? String(appRep.normal_end_lng ?? '') : (repKmNum > 0 ? endLng : ''),
        username: appRep && appRep.username ? String(appRep.username) : 'trichy'
    };

    const cols = Object.keys(row);
    const vals = cols.map(c => `'${escSql(row[c])}'`);
    return `INSERT INTO reports (${cols.join(', ')}) VALUES (${vals.join(', ')})`;
}

/**
 * Builds strict MySQL-safe batched INSERT statements for telemetry rows.
 */
function buildPacketInsertBatches(imei, packets, batchSize = 150) {
    const cols = ['dt', 'dt_s', 'imei', 'lat', 'lng', 'speed', 'battery', 'i_time', 'i_status', 'course', 'overspeed', 'jcb_ac', 'totel_km', 't_w', 'pack_count'];
    const sqls = [];

    for (let b = 0; b < packets.length; b += batchSize) {
        const batch = packets.slice(b, b + batchSize);
        const values = batch.map(p => {
            const dt = String(p.dt || '1970-01-01 00:00:00').slice(0, 19);
            const rawDts = String(p.dt_s || '');
            const dts = (!rawDts || rawDts.startsWith('0000')) ? utcToIstString(dt) : rawDts.slice(0, 19);
            const lat = clampStr(p.lat, 12, '+0.000000');
            const lng = clampStr(p.lng, 12, '+0.000000');
            const spd = clampStr(p.speed, 4, '0');
            const bat = clampStr(p.battery, 10, '12.0');

            // Clamp integer i_time to 9999 so varchar(4) never overflows in STRICT_TRANS_TABLES
            let itRaw = p.i_time === null || p.i_time === undefined || p.i_time === '' ? '0' : String(p.i_time);
            if (/^\d+$/.test(itRaw) && itRaw.length > 4) itRaw = '9999';
            const it = clampStr(itRaw, 4, '0');

            const is = clampStr(p.i_status, 1, '0');
            const crs = clampStr(p.course, 10, '0');
            const os = clampStr(p.overspeed, 5, '0');
            const jcb = clampStr(p.jcb_ac, 50, '0-0-0-0');
            const odo = clampStr(p.totel_km, 50, '0.000-0.000');
            const tw = clampStr(p.t_w, 50, '+0.0$0');
            const pcNum = parseInt(p.pack_count, 10);
            const pc = Number.isFinite(pcNum) ? pcNum : 0;

            return `('${escSql(dt)}', '${escSql(dts)}', '${escSql(imei)}', '${escSql(lat)}', '${escSql(lng)}', '${escSql(spd)}', '${escSql(bat)}', '${escSql(it)}', '${escSql(is)}', '${escSql(crs)}', '${escSql(os)}', '${escSql(jcb)}', '${escSql(odo)}', '${escSql(tw)}', ${pc})`;
        });
        sqls.push(`INSERT INTO \`${imei}\` (${cols.join(', ')}) VALUES ${values.join(', ')}`);
    }
    return sqls;
}

/**
 * Determines the required hardware lock trigger offset on dev.igps.io and any shift needed
 * for subsequent days (dt >= utcNextStart) to preserve monotonic continuity without erasing real driving.
 */
function computeDevLockTriggerAndCascade({
    devTrgOffset = null,
    liveTrgOffset = null,
    appEndOdo = 0,
    devSyncedEndOdo = 0,
    devOrigEndOdo = null,
    devLaterFirstOdo = null,
    liveLaterFirstOdo = null
}) {
    const devVsAppDelta = devSyncedEndOdo - appEndOdo;
    let targetDevOffset = (liveTrgOffset || 0) + devVsAppDelta;

    // Preserve a higher pre-existing dev trigger created after an older target date
    if (devTrgOffset !== null && devTrgOffset > targetDevOffset + 0.005 && devLaterFirstOdo !== null && liveLaterFirstOdo !== null) {
        const liveRawLater0 = liveLaterFirstOdo - (liveTrgOffset || 0);
        const existingLaterOffset = devLaterFirstOdo - liveRawLater0;
        if (Math.abs(existingLaterOffset - devTrgOffset) < 1.0) {
            const devDelta = (devOrigEndOdo !== null && Math.abs(devSyncedEndOdo - devOrigEndOdo) > 0.005)
                ? (devSyncedEndOdo - devOrigEndOdo)
                : 0;
            targetDevOffset = devTrgOffset + devDelta;
        }
    }

    let laterShift = 0;
    if (devLaterFirstOdo !== null) {
        if (liveLaterFirstOdo !== null) {
            const liveRawLater0 = liveLaterFirstOdo - (liveTrgOffset || 0);
            laterShift = (liveRawLater0 + targetDevOffset) - devLaterFirstOdo;
        }
        if ((devLaterFirstOdo + laterShift) < devSyncedEndOdo - 0.005) {
            laterShift = devSyncedEndOdo - devLaterFirstOdo;
        }
    }

    return {
        targetDevOffset: Math.abs(targetDevOffset) > 0.005 ? Number(targetDevOffset.toFixed(3)) : 0,
        laterShift: Math.abs(laterShift) > 0.005 ? Number(laterShift.toFixed(3)) : 0
    };
}

/**
 * Generates CREATE TRIGGER SQL preserving dual-odometer ('left-right') and single-odometer formats.
 */
function buildLockTriggerSql(imei, offsetKm) {
    const offStr = Number(offsetKm).toFixed(3);
    return `CREATE TRIGGER \`trg_${imei}_lock_km\` BEFORE INSERT ON \`${imei}\` FOR EACH ROW BEGIN IF (NEW.pack_count IS NULL OR NEW.pack_count < 90000) AND NEW.totel_km IS NOT NULL THEN IF NEW.totel_km LIKE '%-%' THEN SET NEW.totel_km = CONCAT(ROUND(CAST(SUBSTRING_INDEX(NEW.totel_km, '-', 1) AS DECIMAL(10,3)) + ${offStr}, 3), '-', ROUND(CAST(SUBSTRING_INDEX(NEW.totel_km, '-', -1) AS DECIMAL(10,3)) + ${offStr}, 3)); ELSE SET NEW.totel_km = CAST(ROUND(CAST(NEW.totel_km AS DECIMAL(10,3)) + ${offStr}, 3) AS CHAR); END IF; END IF; END`;
}

/**
 * Creates the service layer used by /api/preview_sync and /api/sync_app_to_panel.
 */
function createSyncAppService({
    axios,
    engine,
    queryEndpoint,
    queryEndpointWithRetry,
    extractTriggerOffset,
    haversineMeters,
    lookupVehicleName
}) {
    const activeSyncImeis = new Set();

    async function fetchTelemetryPlaybackStats(host, imei, dateStr, username, utcStart, utcEnd) {
        let playbackKm = null;
        let hwRows = null;
        try {
            const p = new URLSearchParams();
            p.append('imei', imei);
            p.append('from', `${dateStr} 00:00:00`);
            p.append('to', `${dateStr} 23:59:59`);
            p.append('username', username);
            p.append('action', 'history_web');
            const hRes = await axios.post(`http://${host}/http.php`, p.toString(), {
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, timeout: 15000
            });
            if (Array.isArray(hRes.data) && hRes.data.length > 0) {
                hwRows = hRes.data;
                const o0 = parseOdoPair(hwRows[0].totel_km).right;
                const o1 = parseOdoPair(hwRows[hwRows.length - 1].totel_km).right;
                if (Number.isFinite(o0) && Number.isFinite(o1)) {
                    playbackKm = `${Math.max(0, o1 - o0).toFixed(1)} Km`;
                }
            }
        } catch (e) {}

        if (playbackKm === null) {
            try {
                const firstRows = await queryEndpoint(host, `SELECT totel_km FROM \`${imei}\` WHERE dt >= '${utcStart}' AND dt <= '${utcEnd}' ORDER BY dt ASC, sno ASC LIMIT 1`);
                const lastRows = await queryEndpoint(host, `SELECT totel_km FROM \`${imei}\` WHERE dt >= '${utcStart}' AND dt <= '${utcEnd}' ORDER BY dt DESC, sno DESC LIMIT 1`);
                if (Array.isArray(firstRows) && firstRows.length > 0 && Array.isArray(lastRows) && lastRows.length > 0) {
                    const o0 = parseOdoPair(firstRows[0].totel_km).right;
                    const o1 = parseOdoPair(lastRows[0].totel_km).right;
                    if (Number.isFinite(o0) && Number.isFinite(o1)) {
                        playbackKm = `${Math.max(0, o1 - o0).toFixed(1)} Km`;
                    }
                }
            } catch (e) {}
        }

        return { playbackKm, hwRows };
    }

    async function previewSync(imei, date) {
        const { utcStart, utcEnd } = getIstUtcWindow(date);
        const vehicleName = lookupVehicleName ? lookupVehicleName(imei) : String(imei);

        let appReportKm = null;
        let appCount = 0;
        let devReportKm = null;
        let devCount = 0;

        try {
            const repRows = await queryEndpoint('igps.io', `SELECT km FROM reports WHERE imei = '${escSql(imei)}' AND dt = '${date} 00:00:00' LIMIT 1`);
            if (Array.isArray(repRows) && repRows.length > 0) appReportKm = repRows[0].km;
        } catch (e) {}

        let dbInvalidCoords = 0;
        try {
            const cntRows = await queryEndpoint('igps.io', `SELECT count(*) as cnt, SUM(CASE WHEN ABS(CAST(lat AS DECIMAL(10,6))) < 1 OR ABS(CAST(lng AS DECIMAL(10,6))) < 1 THEN 1 ELSE 0 END) as zc FROM \`${imei}\` WHERE dt >= '${utcStart}' AND dt <= '${utcEnd}'`);
            if (Array.isArray(cntRows) && cntRows.length > 0) {
                appCount = Number(cntRows[0].cnt) || 0;
                dbInvalidCoords = Number(cntRows[0].zc) || 0;
            }
        } catch (e) {}

        const appStats = await fetchTelemetryPlaybackStats('igps.io', imei, date, 'igps', utcStart, utcEnd);
        let gapSourceRows = appStats.hwRows;
        if (!Array.isArray(gapSourceRows) || gapSourceRows.length === 0) {
            try {
                const rawCheck = await queryEndpoint('igps.io', `SELECT lat, lng, totel_km FROM \`${imei}\` WHERE dt >= '${utcStart}' AND dt <= '${utcEnd}' ORDER BY dt ASC, sno ASC`);
                if (Array.isArray(rawCheck)) gapSourceRows = rawCheck;
            } catch (e) {}
        }
        const gapCounts = computeSafeGapsAndInvalidCount(gapSourceRows, haversineMeters);
        const gapsCount = gapCounts.gapsCount;
        const invalidCoordsCount = Math.max(gapCounts.invalidCoordsCount, dbInvalidCoords);

        try {
            const repRows = await queryEndpoint('dev.igps.io', `SELECT km FROM reports WHERE imei = '${escSql(imei)}' AND dt = '${date} 00:00:00' LIMIT 1`);
            if (Array.isArray(repRows) && repRows.length > 0) devReportKm = repRows[0].km;
        } catch (e) {}

        try {
            const cntRows = await queryEndpoint('dev.igps.io', `SELECT count(*) as cnt FROM \`${imei}\` WHERE dt >= '${utcStart}' AND dt <= '${utcEnd}'`);
            if (Array.isArray(cntRows) && cntRows.length > 0) devCount = Number(cntRows[0].cnt) || 0;
        } catch (e) {}

        const devStats = await fetchTelemetryPlaybackStats('dev.igps.io', imei, date, 'trichy', utcStart, utcEnd);

        return {
            success: true,
            vehicleName,
            appPoints: appCount,
            appReportKm,
            appPlaybackKm: appStats.playbackKm,
            devPoints: devCount,
            devReportKm,
            devPlaybackKm: devStats.playbackKm,
            gapsCount,
            invalidCoordsCount
        };
    }

    async function syncSingleVehicleAppToPanel(imei, date, target_km) {
        if (activeSyncImeis.has(imei)) {
            engine.log(`[SYNC-MODE] [${imei}] Already syncing in background. Skipping duplicate trigger.`);
            return { skipped: true };
        }
        activeSyncImeis.add(imei);
        try {
            engine.log(`[SYNC-MODE] [${imei}] Step 1/6: Fetching telemetry, reports & triggers from App (igps.io) and Panel (dev.igps.io)...`);
            const { utcStart, utcEnd, utcNextStart } = getIstUtcWindow(date);

            const repRows = await queryEndpointWithRetry('igps.io', `SELECT * FROM reports WHERE imei = '${escSql(imei)}' AND dt = '${date} 00:00:00' LIMIT 1`, 'select', true);
            const appRep = (Array.isArray(repRows) && repRows.length > 0) ? repRows[0] : null;

            const rawPackets = await queryEndpointWithRetry('igps.io', `SELECT * FROM \`${imei}\` WHERE dt >= '${utcStart}' AND dt <= '${utcEnd}' ORDER BY dt ASC, sno ASC`, 'select', true);
            if (!Array.isArray(rawPackets) || rawPackets.length === 0) {
                engine.log(`[SYNC-MODE] [${imei}] ⚠️ No telemetry packets found on App for ${date}. Skipping.`);
                return { empty: true };
            }
            engine.log(`[SYNC-MODE] [${imei}] Step 2/6: Loaded ${rawPackets.length} raw packets from App (${appRep ? `Report KM: ${appRep.km}` : 'No App report row'}).`);

            const liveTrgOffset = await extractTriggerOffset('igps.io', imei);
            const devTrgOffset = await extractTriggerOffset('dev.igps.io', imei);
            const devPrevRows = await queryEndpoint('dev.igps.io', `SELECT totel_km FROM \`${imei}\` WHERE dt < '${utcStart}' ORDER BY dt DESC, sno DESC LIMIT 1`);
            const devCurLastRows = await queryEndpoint('dev.igps.io', `SELECT totel_km FROM \`${imei}\` WHERE dt >= '${utcStart}' AND dt <= '${utcEnd}' ORDER BY dt DESC, sno DESC LIMIT 1`);
            const devLaterRows = await queryEndpoint('dev.igps.io', `SELECT totel_km FROM \`${imei}\` WHERE dt >= '${utcNextStart}' ORDER BY dt ASC, sno ASC LIMIT 1`);
            const liveLaterRows = await queryEndpoint('igps.io', `SELECT totel_km FROM \`${imei}\` WHERE dt >= '${utcNextStart}' ORDER BY dt ASC, sno ASC LIMIT 1`);

            const devPrevLastTotelKm = (Array.isArray(devPrevRows) && devPrevRows.length > 0) ? devPrevRows[0].totel_km : null;
            const devOrigEndOdo = (Array.isArray(devCurLastRows) && devCurLastRows.length > 0)
                ? parseOdoPair(devCurLastRows[0].totel_km).right : null;
            const devLaterFirstOdo = (Array.isArray(devLaterRows) && devLaterRows.length > 0)
                ? parseOdoPair(devLaterRows[0].totel_km).right : null;
            const liveLaterFirstOdo = (Array.isArray(liveLaterRows) && liveLaterRows.length > 0)
                ? parseOdoPair(liveLaterRows[0].totel_km).right : null;

            const {
                packets: bridgedPackets,
                totalBridgedAdded,
                cleanedInvalidCoords,
                skippedExtremeJumps
            } = sanitizeAndBridgePackets(rawPackets, imei, haversineMeters);
            engine.log(`[SYNC-MODE] [${imei}] Step 3/6: Cleaned ${cleanedInvalidCoords} invalid coord(s), auto-bridged ${totalBridgedAdded} gap point(s)${skippedExtremeJumps > 0 ? ` (skipped ${skippedExtremeJumps} extreme >100km jump)` : ''}.`);

            const hasExplicitTarget = target_km !== null && target_km !== undefined && target_km !== '' && !Number.isNaN(Number(target_km));
            const appRawEndOdo = parseOdoPair(rawPackets[rawPackets.length - 1].totel_km).right;
            const cal = calibrateSyncOdometers(bridgedPackets, {
                targetKm: hasExplicitTarget ? Number(target_km) : null,
                appRep,
                devPrevLastTotelKm
            });
            engine.log(`[SYNC-MODE] [${imei}] Step 4/6: Odometer calibrated (${cal.startOdo.toFixed(3)} -> ${cal.endOdo.toFixed(3)} Km, target=${cal.desiredKm.toFixed(3)} Km).`);

            engine.log(`[SYNC-MODE] [${imei}] Step 5/6: Writing ${bridgedPackets.length} sanitized packets & full reports to dev.igps.io...`);
            await queryEndpointWithRetry('dev.igps.io', `DROP TRIGGER IF EXISTS \`trg_${imei}_lock_km\``, 'update', true);
            const existingDevCntRes = await queryEndpoint('dev.igps.io', `SELECT COUNT(*) as cnt FROM \`${imei}\` WHERE dt >= '${utcStart}' AND dt <= '${utcEnd}'`);
            let existingDevCnt = (Array.isArray(existingDevCntRes) && existingDevCntRes.length > 0) ? (Number(existingDevCntRes[0].cnt) || 0) : 0;
            if (existingDevCnt > 25000) {
                while (existingDevCnt > 0) {
                    await queryEndpointWithRetry('dev.igps.io', `DELETE FROM \`${imei}\` WHERE dt >= '${utcStart}' AND dt <= '${utcEnd}' LIMIT 50000`, 'update', true);
                    const remRes = await queryEndpoint('dev.igps.io', `SELECT COUNT(*) as cnt FROM \`${imei}\` WHERE dt >= '${utcStart}' AND dt <= '${utcEnd}'`);
                    existingDevCnt = (Array.isArray(remRes) && remRes.length > 0) ? (Number(remRes[0].cnt) || 0) : 0;
                }
            } else {
                await queryEndpointWithRetry('dev.igps.io', `DELETE FROM \`${imei}\` WHERE dt >= '${utcStart}' AND dt <= '${utcEnd}'`, 'update', true);
            }

            const batchSqls = buildPacketInsertBatches(imei, bridgedPackets, 150);
            for (const insSql of batchSqls) {
                await queryEndpointWithRetry('dev.igps.io', insSql, 'update', true);
            }

            if (appRep || cal.desiredKm > 0 || hasExplicitTarget) {
                await queryEndpointWithRetry('dev.igps.io', `DELETE FROM reports WHERE imei = '${escSql(imei)}' AND dt = '${date} 00:00:00'`, 'update', true);
                const firstValidPkt = bridgedPackets.find(p => isValidCoord(parseCoord(p.lat), parseCoord(p.lng))) || bridgedPackets[0];
                const lastValidPkt = [...bridgedPackets].reverse().find(p => isValidCoord(parseCoord(p.lat), parseCoord(p.lng))) || bridgedPackets[bridgedPackets.length - 1];
                const insRepSql = buildReportInsertSql(imei, date, appRep, {
                    desiredKm: cal.desiredKm,
                    hasExplicitTarget,
                    firstPacket: firstValidPkt,
                    lastPacket: lastValidPkt
                });
                await queryEndpointWithRetry('dev.igps.io', insRepSql, 'update', true);
            }

            const { targetDevOffset, laterShift } = computeDevLockTriggerAndCascade({
                devTrgOffset,
                liveTrgOffset,
                appEndOdo: Number.isFinite(appRawEndOdo) ? appRawEndOdo : cal.appOrigEndOdo,
                devSyncedEndOdo: cal.endOdo,
                devOrigEndOdo: Number.isFinite(devOrigEndOdo) ? devOrigEndOdo : null,
                devLaterFirstOdo: Number.isFinite(devLaterFirstOdo) ? devLaterFirstOdo : null,
                liveLaterFirstOdo: Number.isFinite(liveLaterFirstOdo) ? liveLaterFirstOdo : null
            });

            if (laterShift !== 0) {
                const shiftSql = `UPDATE \`${imei}\` SET totel_km = CASE WHEN totel_km LIKE '%-%' THEN CONCAT(ROUND(CAST(SUBSTRING_INDEX(totel_km, '-', 1) AS DECIMAL(10,3)) + ${laterShift.toFixed(3)}, 3), '-', ROUND(CAST(SUBSTRING_INDEX(totel_km, '-', -1) AS DECIMAL(10,3)) + ${laterShift.toFixed(3)}, 3)) ELSE CAST(ROUND(CAST(totel_km AS DECIMAL(10,3)) + ${laterShift.toFixed(3)}, 3) AS CHAR) END WHERE dt >= '${utcNextStart}' AND totel_km IS NOT NULL`;
                await queryEndpointWithRetry('dev.igps.io', shiftSql, 'update', true);
                engine.log(`[SYNC-MODE] [${imei}] Shifted subsequent days (>= ${utcNextStart}) by ${laterShift >= 0 ? '+' : ''}${laterShift.toFixed(3)} Km for continuity.`);
            }

            if (targetDevOffset !== 0) {
                const trgSql = buildLockTriggerSql(imei, targetDevOffset);
                await queryEndpointWithRetry('dev.igps.io', trgSql, 'update', true);
                engine.log(`[SYNC-MODE] [${imei}] Re-armed hardware lock trigger trg_${imei}_lock_km (+${targetDevOffset.toFixed(3)} Km).`);
            }

            engine.log(`[SYNC-MODE] [${imei}] Step 6/6: Verifying Web Panel state on dev.igps.io...`);
            const verifyStats = await fetchTelemetryPlaybackStats('dev.igps.io', imei, date, 'trichy', utcStart, utcEnd);
            const cntCheck = await queryEndpoint('dev.igps.io', `SELECT COUNT(*) as cnt, MIN(dt_s) as min_dts, MAX(dt_s) as max_dts FROM \`${imei}\` WHERE dt >= '${utcStart}' AND dt <= '${utcEnd}'`);
            const dbCnt = (Array.isArray(cntCheck) && cntCheck.length > 0) ? Number(cntCheck[0].cnt) : bridgedPackets.length;
            const hwCnt = Array.isArray(verifyStats.hwRows) ? verifyStats.hwRows.length : dbCnt;
            engine.log(`[SYNC-MODE] [${imei}] ✅ SYNC COMPLETE! dev.igps.io DB=${dbCnt} rows (Playback=${hwCnt} pts), Span=${cal.startOdo.toFixed(3)} -> ${cal.endOdo.toFixed(3)} Km (${verifyStats.playbackKm || `${cal.desiredKm.toFixed(1)} Km`}), Trigger=${targetDevOffset !== 0 ? `+${targetDevOffset.toFixed(3)}` : 'None needed'}`);

            engine.save_history(imei, 'sync_app', cal.desiredKm || 0, cal.startOdo || 0, cal.endOdo || 0, 0, 0, date);

            return {
                success: true,
                imei,
                date,
                rawCount: rawPackets.length,
                syncedCount: bridgedPackets.length,
                dbCnt,
                hwCnt,
                cleanedInvalidCoords,
                totalBridgedAdded,
                startOdo: cal.startOdo,
                endOdo: cal.endOdo,
                desiredKm: cal.desiredKm,
                playbackKm: verifyStats.playbackKm,
                laterShift,
                targetDevOffset
            };
        } finally {
            activeSyncImeis.delete(imei);
        }
    }

    return {
        fetchTelemetryPlaybackStats,
        previewSync,
        syncSingleVehicleAppToPanel
    };
}

module.exports = {
    escSql,
    clampStr,
    getIstUtcWindow,
    isValidCoord,
    parseCoord,
    formatCoord,
    parseOdoPair,
    formatOdoPair,
    utcToIstString,
    computeSafeGapsAndInvalidCount,
    sanitizeAndBridgePackets,
    calibrateSyncOdometers,
    scaleCsvKmList,
    buildReportInsertSql,
    buildPacketInsertBatches,
    computeDevLockTriggerAndCascade,
    buildLockTriggerSql,
    createSyncAppService
};
