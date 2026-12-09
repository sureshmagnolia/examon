import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createAdminClient } from '../lib/supabase-admin.mjs';

function loadEnvFile(filePath) {
    if (!fs.existsSync(filePath)) return;
    const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
    for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const eqIdx = trimmed.indexOf('=');
        if (eqIdx === -1) continue;
        const key = trimmed.slice(0, eqIdx).trim();
        let val = trimmed.slice(eqIdx + 1).trim();
        if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
            val = val.slice(1, -1);
        }
        if (!(key in process.env)) process.env[key] = val;
    }
}

function parseJsonSafe(raw, fallback) {
    if (raw === undefined || raw === null) return fallback;
    if (typeof raw !== 'string') return raw;
    try {
        return JSON.parse(raw);
    } catch {
        return fallback;
    }
}

function calculateDataHash(data) {
    if (!data) return '';
    const str = typeof data === 'string' ? data : JSON.stringify(data);
    return crypto.createHash('sha256').update(str, 'utf8').digest('hex').slice(0, 16);
}

function generateSessionId(sessionKey) {
    return String(sessionKey).replace(/^(\d{2})[-.](\d{2})[-.](\d{4})/, '$1.$2.$3');
}

function parseArgs(argv) {
    const args = { file: null, collegeId: null, adminEmail: null };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--college-id' && argv[i + 1]) args.collegeId = argv[++i];
        else if (a === '--admin-email' && argv[i + 1]) args.adminEmail = argv[++i];
        else if (!a.startsWith('-') && !args.file) args.file = a;
    }
    return args;
}

function getShardId(sessionKey) {
    try {
        const [dRaw] = String(sessionKey || '').split('|');
        const parts = (dRaw || '').trim().replace(/-/g, '.').split('.');
        if (parts.length < 3) return 'unknown';
        return `${parts[2]}-${parts[1].padStart(2, '0')}-${parts[0].padStart(2, '0')}`;
    } catch {
        return 'unknown';
    }
}

async function main() {
    loadEnvFile(path.resolve('.env'));
    loadEnvFile(path.resolve('.env.local'));

    const opts = parseArgs(process.argv.slice(2));
    if (!opts.file) {
        console.error('Usage: node scripts/import_backup.mjs <backup.json> [--college-id <id>] [--admin-email <email>]');
        process.exit(1);
    }

    const backupPath = path.resolve(opts.file);
    if (!fs.existsSync(backupPath)) {
        console.error(`Backup file not found: ${backupPath}`);
        process.exit(1);
    }

    const backup = JSON.parse(fs.readFileSync(backupPath, 'utf8'));
    const cid = (opts.collegeId || process.env.EXAMON_COLLEGE_ID || 'college_main').trim();
    const adminEmail = (opts.adminEmail || process.env.ADMIN_EMAIL || 'sureshmagnolia@gmail.com')
        .split(',')[0]
        .trim()
        .toLowerCase();

    const supabase = createAdminClient(process.env);
    const nowIso = new Date().toISOString();

    const students = Array.isArray(backup.examBaseData)
        ? backup.examBaseData
        : parseJsonSafe(backup.examBaseData, []);
    const staffList = parseJsonSafe(backup.examStaffData, []);
    const staffEmails = Array.from(
        new Set(
            (Array.isArray(staffList) ? staffList : [])
                .map((s) => (s?.email || '').trim().toLowerCase())
                .filter(Boolean)
        )
    );

    const baseDataHash = calculateDataHash(students);
    const collegeName = typeof backup.examCollegeName === 'string' && backup.examCollegeName.trim()
        ? backup.examCollegeName.trim()
        : 'My College';

    console.log(`Importing backup into college "${collegeName}" (${cid})...`);
    console.log(`- Admin: ${adminEmail}`);
    console.log(`- Students: ${students.length}, Staff: ${staffList.length}`);

    // 1. Global whitelist
    await supabase.from('global_settings').upsert({
        doc_id: 'whitelist',
        data: { emails: [adminEmail] },
        updated_at: nowIso
    });

    // 2. Root college doc
    const rootData = {
        examCollegeName: collegeName,
        admins: [adminEmail],
        allowedUsers: [adminEmail],
        staffAccessList: staffEmails,
        baseDataHash,
        lastUploadEvent: nowIso,
        lastUpdated: nowIso
    };
    for (const k of [
        'invigRoles', 'invigDepartments', 'invigDesignations',
        'invigGlobalTarget', 'invigGuestTarget', 'invigVacationTarget',
        'invigVacationConfig', 'invigVacationDutyDates', 'invigGoogleScriptUrl',
        'invigSettings'
    ]) {
        if (backup[k] !== undefined) rootData[k] = backup[k];
    }
    await supabase.from('colleges').upsert({ id: cid, data: rootData, updated_at: nowIso });

    // 3. system_data documents
    const pickKeys = (keys) => {
        const obj = {};
        for (const k of keys) {
            if (backup[k] !== undefined) {
                obj[k] = typeof backup[k] === 'string' ? backup[k] : JSON.stringify(backup[k]);
            }
        }
        return obj;
    };

    const systemDocs = {
        settings: {
            ...pickKeys([
                'examCollegeName', 'examRoomConfig', 'examStreamsConfig',
                'examSessionNames', 'examRulesConfig', 'examRemunerationConfig',
                'examAllKnownSessions', 'examMixingStrategy', 'studentPortalGateMinutes',
                'examProformaOfficials'
            ]),
            lastUpdated: nowIso
        },
        operations: pickKeys(['examAllKnownSessions']),
        allocation: pickKeys(['examScribeList']),
        staff: {
            ...pickKeys(['examStaffData', 'examInvigilatorMapping']),
            lastUpdated: nowIso
        },
        slots: {
            ...(backup.invigAdvanceUnavailability !== undefined
                ? {
                    invigAdvanceUnavailability: typeof backup.invigAdvanceUnavailability === 'string'
                        ? backup.invigAdvanceUnavailability
                        : JSON.stringify(backup.invigAdvanceUnavailability)
                }
                : {}),
            lastUpdated: nowIso
        },
        tombstones: {
            tombstones: parseJsonSafe(backup.examDeletedSessions, {})
        }
    };

    for (const [docId, docData] of Object.entries(systemDocs)) {
        await supabase.from('college_system_data').upsert({
            college_id: cid,
            doc_id: docId,
            data: docData,
            updated_at: nowIso
        });
    }

    // 4. Slots daily shards
    const slotsRaw = backup.examInvigilationSlots || backup.invigilationSlots;
    const slotsMap = parseJsonSafe(slotsRaw, {});
    const dailyShards = {};
    for (const [sKey, slotVal] of Object.entries(slotsMap || {})) {
        const sid = getShardId(sKey);
        if (!dailyShards[sid]) dailyShards[sid] = {};
        dailyShards[sid][sKey] = slotVal;
    }
    for (const [sid, shardObj] of Object.entries(dailyShards)) {
        await supabase.from('slots_daily').upsert({
            college_id: cid,
            shard_id: sid,
            data: { data: JSON.stringify(shardObj), lastUpdated: nowIso },
            updated_at: nowIso
        });
    }

    // 5. Modular sessions + session_students
    const roomAllotMap = parseJsonSafe(backup.examRoomAllotment, {});
    const qpMap = parseJsonSafe(backup.examQPCodes, {});
    const absMap = parseJsonSafe(backup.examAbsenteeList, {});
    const scribeAllotMap = parseJsonSafe(backup.examScribeAllotment, {});
    const invigMap = parseJsonSafe(backup.examInvigilatorMapping, {});
    const knownSessions = parseJsonSafe(backup.examAllKnownSessions, []);

    const studentsBySession = new Map();
    for (const stu of students) {
        const d = (stu?.Date || '').trim();
        const t = (stu?.Time || '').trim();
        if (!d || !t) continue;
        const sk = `${d} | ${t}`;
        if (!studentsBySession.has(sk)) studentsBySession.set(sk, []);
        studentsBySession.get(sk).push(stu);
    }

    const allSessionKeys = Array.from(
        new Set([
            ...studentsBySession.keys(),
            ...(Array.isArray(knownSessions) ? knownSessions : []),
            ...Object.keys(roomAllotMap || {})
        ])
    );

    const publicSessionsIndex = {};
    const todayMidnight = new Date();
    todayMidnight.setHours(0, 0, 0, 0);

    for (const sk of allSessionKeys) {
        const parts = sk.split('|').map((x) => x.trim());
        if (parts.length < 2) continue;
        const [cleanDate, cleanTime] = parts;
        const sessionId = generateSessionId(sk);
        const sessStudents = studentsBySession.get(sk) || [];
        const sHash = calculateDataHash(sessStudents);
        const tsParts = cleanDate.replace(/-/g, '.').split('.');
        const examTs = tsParts.length >= 3 ? new Date(`${tsParts[2]}-${tsParts[1]}-${tsParts[0]}`).getTime() : 0;

        await supabase.from('exam_sessions').upsert({
            college_id: cid,
            session_id: sessionId,
            exam_timestamp: Number.isFinite(examTs) ? examTs : null,
            data: {
                id: sessionId,
                date: cleanDate,
                time: cleanTime,
                sessionHash: sHash,
                roomAllotment: roomAllotMap[sk] || [],
                qpCodes: qpMap[sk] || {},
                absentees: absMap[sk] || [],
                scribeAllotment: scribeAllotMap[sk] || {},
                invigilatorMapping: invigMap[sk] || {},
                meta: {
                    studentCount: sessStudents.length,
                    sessionHash: sHash,
                    lastUpdated: nowIso,
                    examTimestamp: Number.isFinite(examTs) ? examTs : 0
                }
            },
            updated_at: nowIso
        });

        await supabase.from('session_students').upsert({
            college_id: cid,
            doc_id: sessionId,
            data: { students: sessStudents, lastUpdated: nowIso },
            updated_at: nowIso
        });

        // Publish non-expired sessions to public_seating if room allotment exists
        if (examTs >= todayMidnight.getTime() && Array.isArray(roomAllotMap[sk]) && roomAllotMap[sk].length > 0) {
            const pubDocId = `${cid}_${sessionId}`;
            const studentMap = {};
            for (const room of roomAllotMap[sk]) {
                for (const s of room.students || []) {
                    const reg = String(
                        s['Register Number'] || s.RegisterNo || s.regNo || s['Reg No'] || s.RegNo || ''
                    ).trim().toUpperCase();
                    if (!reg) continue;
                    studentMap[reg] = {
                        room: room.roomName || '',
                        seat: s.seat || '?',
                        name: s.Name || '',
                        course: s.Course || ''
                    };
                }
            }
            await supabase.from('public_seating').upsert({
                doc_id: pubDocId,
                college_id: cid,
                data: { collegeId: cid, students: studentMap },
                updated_at: nowIso
            });
            publicSessionsIndex[sk] = { docId: pubDocId, lastUpdated: Date.now() };
        }
    }

    await supabase.from('public_seating').upsert({
        doc_id: cid,
        college_id: cid,
        data: {
            collegeId: cid,
            collegeName,
            gateMinutes: parseInt(backup.studentPortalGateMinutes, 10) || 45,
            sessions: publicSessionsIndex
        },
        updated_at: nowIso
    });

    // 6. Upload examBaseData.json to Supabase Storage
    const { error: uploadErr } = await supabase.storage
        .from('examflow-storage')
        .upload(`colleges/${cid}/data/examBaseData.json`, JSON.stringify(students), {
            upsert: true,
            contentType: 'application/json'
        });

    if (uploadErr) {
        throw new Error(`Storage upload failed: ${uploadErr.message}`);
    }

    console.log(`✅ Import complete! Sessions: ${allSessionKeys.length}, Daily slot shards: ${Object.keys(dailyShards).length}`);
}

main().catch((err) => {
    console.error('❌ Import failed:', err);
    process.exit(1);
});
