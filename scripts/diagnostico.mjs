// ============================================================================
// diagnostico.mjs — Utilidades de inspección read-only de Supabase.
// Reemplaza los antiguos scripts sueltos de scratch/ (testEnrollments, testIds,
// testJoin, testReemplazo). Todos consultan la BD sin escribir nada.
//
//   node scripts/diagnostico.mjs              → corre todos los chequeos
//   node scripts/diagnostico.mjs enrollments  → muestra enrollments de ejemplo
//   node scripts/diagnostico.mjs ids          → verifica project/cohort/enrollment ids
//   node scripts/diagnostico.mjs join         → enrollment + candidate (join)
//   node scripts/diagnostico.mjs rutas        → distribución de rutas/grupos
//   node scripts/diagnostico.mjs ponderados [salida.csv] → ponderado del Excel vs
//                                               el del dashboard, y quién llega al 70%
// ============================================================================
import { createClient } from '@supabase/supabase-js';
import { credencialesLectura } from './_env.mjs';
import fs from 'fs';
import { calcularAsistencia } from '../src/lib/asistencia.js';
import { aplicarTipos, PROGRAMA_HS } from '../src/lib/eventos.js';
import { fasesDeMatricula, rutaActual } from '../src/lib/rutas.js';

// Clave anónima a propósito: estos diagnósticos solo leen y así no pueden
// escribir nada por accidente aunque alguien agregue una consulta de más.
const { url, key } = credencialesLectura();
const supabase = createClient(url, key);

// Los diagnósticos apuntan a Horizontes Senior. Se fija por slug porque la base
// aloja varios programas activos (Círculos de Conocimiento) y `status='active'`
// con `.single()` falla en cuanto hay más de uno.
const PROJECT_SLUG = 'horizontes-senior';
const line = (t) => console.log(`\n${'─'.repeat(60)}\n  ${t}\n${'─'.repeat(60)}`);

// ── Chequeos ────────────────────────────────────────────────────────────────
async function enrollments() {
  line('ENROLLMENTS (muestra)');
  const { data, error } = await supabase.from('program_enrollments').select('*').limit(3);
  if (error) return console.error('Error:', error.message);
  console.log(`Filas de ejemplo: ${data.length}`);
  console.dir(data, { depth: 2 });
}

async function ids() {
  line('IDs: PROJECT → COHORT → ENROLLMENT');
  const { data: proj } = await supabase.from('projects').select('id, name, status').eq('slug', PROJECT_SLUG).single();
  console.log('Proyecto:', proj);
  const { data: coh } = await supabase.from('cohorts').select('id, name, program_id').eq('program_id', proj.id).single();
  console.log('Cohorte:', coh);
  const { data: enrs } = await supabase.from('program_enrollments').select('cohort_id').limit(1);
  console.log('Enrollments apuntan a cohort_id:', enrs[0]?.cohort_id);
  console.log('¿Coincide?:', coh.id === enrs[0]?.cohort_id);
}

async function join() {
  line('ENROLLMENT + CANDIDATE (join)');
  const { data, error } = await supabase.from('program_enrollments').select(`
    id, status, custom_form_data, created_at,
    candidate:candidates(
      id, first_name, last_name, email, city, document_type, document_number, phone, gender, age
    )
  `).limit(1);
  if (error) return console.error('Error:', error.message);
  console.dir(data, { depth: 3 });
}

async function rutas() {
  line('DISTRIBUCIÓN DE RUTAS / GRUPOS');
  const { data: proj } = await supabase.from('projects').select('id').eq('slug', PROJECT_SLUG).single();
  const { data: coh } = await supabase.from('cohorts').select('id').eq('program_id', proj.id).single();

  const { data: enrs } = await supabase.from('program_enrollments').select('custom_form_data').eq('cohort_id', coh.id);
  console.log('Total enrollments:', enrs.length);
  const rutasCount = {};
  enrs.forEach(e => { const r = e.custom_form_data?.ruta_asignada || 'none'; rutasCount[r] = (rutasCount[r] || 0) + 1; });
  console.log('Rutas en enrollments:', rutasCount);

  const { data: apps } = await supabase.from('project_applications').select('custom_answers').eq('cohort_id', coh.id);
  const gruposApps = {};
  apps.forEach(a => { const g = a.custom_answers?.seguimiento_fases?.grupo_asignado || 'none'; gruposApps[g] = (gruposApps[g] || 0) + 1; });
  console.log('Grupos en applications:', gruposApps);
}

// Contrasta el "Total ponderado" del Excel (lo guardan upload_asistencia.mjs y
// upload_junior_circulos.mjs --solo-ponderados en custom_form_data.total_ponderado,
// 0–1) —que es lo que muestran /formacion y la card de certificables desde el
// 2026-10-30— con el que calcula el motor de asistencia (src/lib/asistencia.js),
// con los mismos insumos que useApplicationsData. Si el Excel no da lo esperado,
// aquí se ve quién y por qué componente. Solo activos,
// que es lo que se certifica. Umbral de certificación: 70%.
const UMBRAL_CERTIFICA = 70;
async function ponderados() {
  line('PONDERADO: EXCEL vs DASHBOARD (umbral 70%)');
  const todo = async (q) => { let out = []; for (let d = 0; ; d += 1000) { const { data, error } = await q().range(d, d + 999); if (error) throw error; out = out.concat(data); if (data.length < 1000) break; } return out; };
  const { data: proj } = await supabase.from('projects').select('id').eq('slug', PROJECT_SLUG).single();
  const { data: coh } = await supabase.from('cohorts').select('id').eq('program_id', proj.id).order('created_at').limit(1).single();
  const { data: tipos } = await supabase.from('tipos_evento').select('*').order('orden');
  if (tipos?.length) aplicarTipos(tipos);
  const enrs = (await todo(() => supabase.from('program_enrollments').select('status,custom_form_data,candidates(id,first_name,last_name,document_number)').eq('cohort_id', coh.id)))
    .filter(e => e.custom_form_data?.elegido !== false && e.candidates?.id);
  const filas = await todo(() => supabase.from('session_attendance').select('*').eq('cohort_id', coh.id));
  const { data: eventos } = await supabase.from('eventos').select('id, nombre, codigo, grupo, tipo, fecha_hora_inicio').eq('cohort_id', coh.id);
  const { porCandidato } = calcularAsistencia({
    filas, eventos: eventos || [], programa: PROGRAMA_HS,
    candidatos: enrs.map(e => ({ candidate_id: e.candidates.id, fases: fasesDeMatricula(e.custom_form_data) })),
  });

  const r1 = (v) => (v == null ? null : Math.round(v * 1000) / 10);
  const filasOut = enrs
    .filter(e => e.custom_form_data?.estado_activo !== false && e.status !== 'inactive')
    .map(e => {
      const cf = e.custom_form_data, att = porCandidato[e.candidates.id];
      const excel = r1(cf.total_ponderado);
      const dash = att?.totalPonderado ?? null;
      return {
        nombre: cf.nombre_completo || `${e.candidates.first_name} ${e.candidates.last_name}`.trim(),
        doc: cf.cedula || e.candidates.document_number, ruta: rutaActual(cf),
        excel, dash, dif: excel != null && dash != null ? Math.round((dash - excel) * 10) / 10 : null,
        excelSes: r1(cf.pond_sesiones), dashSes: att?.pctSesiones ?? null,
        excelCaf: r1(cf.pond_cafes), dashCaf: att?.pctCafes ?? null,
        excelEnt: r1(cf.pond_entregables), dashEnt: att?.pctEntregables ?? null,
      };
    })
    .sort((a, b) => (a.ruta || '').localeCompare(b.ruta || '') || a.nombre.localeCompare(b.nombre));

  const certExcel = filasOut.filter(f => f.excel != null && f.excel >= UMBRAL_CERTIFICA);
  const certDash = filasOut.filter(f => f.dash != null && f.dash >= UMBRAL_CERTIFICA);
  const porRuta = (l) => JSON.stringify(l.reduce((o, f) => (o[f.ruta] = (o[f.ruta] || 0) + 1, o), {}));
  console.log(`Activos: ${filasOut.length}  ${porRuta(filasOut)}   (sin ponderado en el Excel: ${filasOut.filter(f => f.excel == null).length})`);
  console.log(`≥${UMBRAL_CERTIFICA}% según el EXCEL (= card del dashboard):${certExcel.length}  ${porRuta(certExcel)}`);
  console.log(`≥${UMBRAL_CERTIFICA}% según el MOTOR:     ${certDash.length}  ${porRuta(certDash)}`);
  console.log(`Excel con total > 100%: ${filasOut.filter(f => f.excel > 100).length}`);

  const desacuerdo = filasOut.filter(f => f.excel != null && f.dash != null && (f.excel >= UMBRAL_CERTIFICA) !== (f.dash >= UMBRAL_CERTIFICA));
  console.log(`
Certifican en uno y no en el otro: ${desacuerdo.length}`);
  for (const f of desacuerdo) console.log(`  ${f.ruta.padEnd(18)} ${f.nombre.padEnd(40)} Excel ${f.excel}  Motor ${f.dash}`);
  const difs = filasOut.filter(f => f.dif != null);
  const media = difs.reduce((s, f) => s + Math.abs(f.dif), 0) / (difs.length || 1);
  console.log(`
Diferencia media |motor − Excel|: ${media.toFixed(1)} pts; más de 5 pts: ${difs.filter(f => Math.abs(f.dif) > 5).length}`);

  const salida = process.argv[3];
  if (salida) {
    const cols = ['ruta', 'nombre', 'doc', 'excel', 'dash', 'dif', 'excelSes', 'dashSes', 'excelCaf', 'dashCaf', 'excelEnt', 'dashEnt'];
    const csv = [cols.join(';'), ...filasOut.map(f => cols.map(c => String(f[c] ?? '').replace(/;/g, ',').replace('.', ',')).join(';'))].join('\n');
    fs.writeFileSync(salida, '﻿' + csv);
    console.log(`
Detalle por persona → ${salida}`);
  }
}

const CHECKS = { enrollments, ids, join, rutas, ponderados };

async function main() {
  const arg = process.argv[2];
  const toRun = arg && CHECKS[arg] ? [arg] : Object.keys(CHECKS);
  if (arg && !CHECKS[arg]) console.log(`⚠️  Chequeo "${arg}" no existe. Disponibles: ${Object.keys(CHECKS).join(', ')}. Corriendo todos.`);
  for (const name of toRun) await CHECKS[name]();
  console.log('');
}

main().catch(err => { console.error('\n❌ Error:', err.message); process.exit(1); });
