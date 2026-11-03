import { useState, useEffect, useMemo } from 'react';
import { supabase } from '../lib/supabase';
import { calcularAsistencia } from '../lib/asistencia';
import { fasesDeMatricula, rutaActual } from '../lib/rutas';
import { PROGRAMA_HS, rutaKPI } from '../lib/eventos';
import { cargarTiposEvento } from '../lib/tiposEvento';
import { SIN_CLASIFICAR, contextoAsistencia, excusasDe } from '../lib/retiros';

// Este hook alimenta el dashboard de Horizontes Senior y se fija por slug, NO por
// status='active': la base es compartida y ya hay más de un programa activo (Círculos
// de Conocimiento). Con varios activos, `.eq('status','active').limit(1)` no garantiza
// cuál devuelve PostgREST y el dashboard podría mostrar los datos del otro programa.
const PROJECT_SLUG = 'horizontes-senior';
// Umbral de certificación sobre el "Total ponderado" oficial de la matriz.
const UMBRAL_CERTIFICACION = 0.7;

// Círculos de Conocimiento es un programa hermano que comparte la tabla `candidates`:
// la mayoría de sus participantes son postulantes de HS que no quedaron seleccionados.
// No hay ningún campo que marque esa continuidad — se deriva cruzando candidate_id.
const CIRCULOS_COHORT_SLUG = 'circulos-de-conocimiento-i-2026';

export function useApplicationsData() {
  const [applications, setApplications] = useState([]);
  const [enrollments, setEnrollments] = useState([]);
  const [project, setProject] = useState(null);
  const [cohort, setCohort] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [socioData, setSocioData] = useState([]);
  const [courseStatus, setCourseStatus] = useState([]);
  const [coursesList, setCoursesList] = useState([]);
  const [sessionAttendance, setSessionAttendance] = useState([]);
  const [eventos, setEventos] = useState([]);
  const [circulosIds, setCirculosIds] = useState(() => new Set());

  const fetchData = async () => {
    try {
      setLoading(true);
      setError(null);

      // 0. Vocabulario de tipos de evento: de él salen los pesos del total
      // ponderado y qué eventos llevan asistencia, así que tiene que estar antes
      // de que se calcule nada. Se cachea, así que Círculos no lo repite.
      await cargarTiposEvento();

      // 1. Proyecto de Horizontes Senior (fijado por slug, ver PROJECT_SLUG)
      const { data: proj, error: projErr } = await supabase
        .from('projects')
        .select('*')
        .eq('slug', PROJECT_SLUG)
        .limit(1)
        .single();
      if (projErr) throw projErr;
      if (!proj) throw new Error(`No se encontró el proyecto con slug "${PROJECT_SLUG}"`);
      setProject(proj);

      // 2. Cohorte del proyecto. El orden es explícito para que, si algún día hay
      //    más de una cohorte, siempre se tome la primera y no una al azar.
      const { data: coh, error: cohErr } = await supabase
        .from('cohorts')
        .select('*')
        .eq('program_id', proj.id)
        .order('created_at', { ascending: true })
        .limit(1)
        .single();
      if (cohErr) throw cohErr;
      setCohort(coh);

      // 3. Get all applications with candidate data
      let allApps = [];
      let page = 0;
      const pageSize = 1000;
      let hasMore = true;

      while (hasMore) {
        const { data: apps, error: appsErr } = await supabase
          .from('project_applications')
          .select(`
            id,
            status,
            current_step,
            selection_scores,
            custom_answers,
            updated_at,
            candidate:candidates(
              id, first_name, last_name, email, phone, age, gender,
              education_level, city, document_type, document_number,
              acquisition_channel, is_active, birth_date,
              formal_experience_months, informal_experience_months
            )
          `)
          .eq('cohort_id', coh.id)
          .range(page * pageSize, (page + 1) * pageSize - 1);

        if (appsErr) throw appsErr;
        
        if (apps && apps.length > 0) {
          allApps = [...allApps, ...apps];
          if (apps.length < pageSize) {
            hasMore = false;
          } else {
            page++;
          }
        } else {
          hasMore = false;
        }
      }
      // 4. Get enrollments
      const { data: enrs, error: enrErr } = await supabase
        .from('program_enrollments')
        .select(`
          id,
          status,
          custom_form_data,
          enrolled_at,
          candidate:candidates(
            id, first_name, last_name, email, city, document_type, document_number, phone, gender, age, birth_date
          )
        `)
        .eq('cohort_id', coh.id);

      if (!enrErr && enrs) {
        setEnrollments(enrs);

        const activeEnrolled = enrs.filter(e => e.custom_form_data?.estado_activo === true);
        const activeCandidateIds = activeEnrolled.map(e => e.candidate?.id).filter(Boolean);

        if (activeCandidateIds.length > 0) {
          const { data: socio } = await supabase
            .from('socio_demographic_data')
            .select('candidate_id, gender_identity')
            .in('candidate_id', activeCandidateIds);
          setSocioData(socio || []);
        } else {
          setSocioData([]);
        }
      } else if (enrErr) {
        console.warn('Could not fetch enrollments:', enrErr);
      }
      
      setApplications(allApps);

      // 4b. Continuidad hacia Círculos de Conocimiento: solo los candidate_id de sus
      //     matrículas, para poder señalar qué postulantes de HS siguieron allí.
      //     Va con maybeSingle() a propósito: si la cohorte no existiera, el dashboard
      //     de Horizontes Senior debe seguir funcionando igual.
      const { data: cohCirc } = await supabase
        .from('cohorts')
        .select('id')
        .eq('slug_application', CIRCULOS_COHORT_SLUG)
        .limit(1)
        .maybeSingle();

      if (cohCirc) {
        const { data: circEnrs, error: circErr } = await supabase
          .from('program_enrollments')
          .select('candidate_id')
          .eq('cohort_id', cohCirc.id);
        if (circErr) console.warn('Could not fetch Círculos enrollments:', circErr.message);
        else setCirculosIds(new Set((circEnrs || []).map((e) => e.candidate_id).filter(Boolean)));
      }

      // 5. Get course progress (formation phase)
      const { data: csRaw } = await supabase
        .from('cohort_course_status')
        .select('candidate_id, course_id, percent_complete, is_active_enrollment')
        .eq('cohort_id', coh.id);

      if (csRaw && csRaw.length > 0) {
        setCourseStatus(csRaw);
        const courseIds = [...new Set(csRaw.map(c => c.course_id))];
        const { data: crsRaw } = await supabase
          .from('education_library')
          .select('id, title')
          .in('id', courseIds);
        setCoursesList(crsRaw || []);
      }

      // 6. Get session attendance (asistencia sesión por sesión) — paginado (>1000 filas)
      let allAttendance = [];
      let saPage = 0;
      let saHasMore = true;
      while (saHasMore) {
        const { data: saRaw, error: saErr } = await supabase
          .from('session_attendance')
          .select('candidate_id, grupo, tipo, actividad, fecha, orden, asistio, observacion')
          .eq('cohort_id', coh.id)
          .range(saPage * pageSize, (saPage + 1) * pageSize - 1);
        if (saErr) { console.warn('Could not fetch session_attendance:', saErr.message); break; }
        if (saRaw && saRaw.length > 0) {
          allAttendance = [...allAttendance, ...saRaw];
          if (saRaw.length < pageSize) saHasMore = false; else saPage++;
        } else saHasMore = false;
      }
      setSessionAttendance(allAttendance);

      // Calendario: define qué actividades EXISTEN, aunque nadie les haya tomado
      // asistencia todavía (ver src/lib/asistencia.js).
      const { data: evs, error: evErr } = await supabase
        .from('eventos')
        .select('id, nombre, codigo, grupo, tipo, fecha_hora_inicio')
        .eq('cohort_id', coh.id);
      if (evErr) console.warn('Could not fetch eventos:', evErr.message);
      setEventos(evs || []);
    } catch (err) {
      console.error('Error fetching data:', err);
      setError(err.message || 'Error al cargar datos');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchData();
  }, []);

  // Formation progress computed from cohort_course_status
  const formationProgress = useMemo(() => {
    if (!courseStatus.length || !enrollments.length) return null;

    const courseNameMap = {};
    coursesList.forEach(c => { courseNameMap[c.id] = c.title; });

    // Determine track (Jr/Sr) per candidate from course title
    const getTrack = (courseTitle) => {
      if (!courseTitle) return 'Jr';
      return courseTitle.includes(' Sr') ? 'Sr' : 'Jr';
    };

    // Group rows by candidate_id
    const byCandidate = {};
    courseStatus.forEach(row => {
      if (!byCandidate[row.candidate_id]) {
        byCandidate[row.candidate_id] = {
          isActive: row.is_active_enrollment,
          routes: [],
        };
      }
      const courseName = courseNameMap[row.course_id] || row.course_id;
      byCandidate[row.candidate_id].routes.push({
        courseId: row.course_id,
        name: courseName,
        pct: typeof row.percent_complete === 'number' ? row.percent_complete : 0,
      });
      if (row.is_active_enrollment) byCandidate[row.candidate_id].isActive = true;
    });

    // Build enrollment lookup for candidate name/email
    const enrollmentMap = {};
    enrollments.forEach(e => {
      if (e.candidate?.id) enrollmentMap[e.candidate.id] = e.candidate;
    });

    const participants = Object.entries(byCandidate).map(([candidateId, data]) => {
      const candidate = enrollmentMap[candidateId];
      const routes = [...data.routes].sort((a, b) => a.name.localeCompare(b.name));
      const track = routes.length > 0 ? getTrack(routes[0].name) : 'Jr';
      const avgProgress = routes.length > 0
        ? routes.reduce((s, r) => s + r.pct, 0) / routes.length
        : 0;

      return {
        candidateId,
        name: candidate ? `${candidate.first_name} ${candidate.last_name}` : 'Desconocido',
        email: candidate?.email || '',
        track,
        isActive: data.isActive,
        avgProgress: Math.round(avgProgress * 10) / 10,
        routes,
      };
    }).sort((a, b) => b.avgProgress - a.avgProgress);

    const active = participants.filter(p => p.isActive);
    const inactive = participants.filter(p => !p.isActive);
    const globalAvg = active.length > 0
      ? Math.round((active.reduce((s, p) => s + p.avgProgress, 0) / active.length) * 10) / 10
      : 0;

    const distribution = { '0–25%': 0, '25–50%': 0, '50–75%': 0, '75–100%': 0 };
    active.forEach(p => {
      if (p.avgProgress < 25) distribution['0–25%']++;
      else if (p.avgProgress < 50) distribution['25–50%']++;
      else if (p.avgProgress < 75) distribution['50–75%']++;
      else distribution['75–100%']++;
    });

    return { participants, active, inactive, globalAvg, distribution };
  }, [courseStatus, coursesList, enrollments]);

  // El cálculo vive en src/lib/asistencia.js porque lo comparten los dos programas.
  // Los candidatos vienen de las matrículas: sin ellos, una actividad del calendario
  // sin filas no sabría a quién corresponde y no aparecería en la tabla.
  // Van con sus FASES (los grupos por los que pasaron, ver src/lib/rutas.js), no con
  // un solo grupo: si no, a quien cambió de ruta se le perdería la asistencia del
  // grupo anterior, porque las filas guardan el grupo del momento.
  const candidatosAsistencia = useMemo(
    () => enrollments
      .filter(e => e.custom_form_data?.elegido !== false && e.candidate?.id)
      .map(e => ({ candidate_id: e.candidate.id, fases: fasesDeMatricula(e.custom_form_data) })),
    [enrollments]
  );

  const asistencia = useMemo(
    () => calcularAsistencia({
      filas: sessionAttendance,
      eventos,
      programa: PROGRAMA_HS,
      candidatos: candidatosAsistencia,
    }),
    [sessionAttendance, eventos, candidatosAsistencia]
  );

  const attendanceByCandidate = asistencia.porCandidato;
  const groupAttendance = asistencia.porGrupo;
  const asistenciaSinCargar = asistencia.sinCargar;

  // Continuidad HS → Círculos de Conocimiento. Responde a "¿qué pasó con los que
  // no quedaron seleccionados?": se cruzan los postulantes de HS contra las
  // matrículas de Círculos. Los que no aparecen en HS llegaron directo por el
  // formulario de Círculos y nunca se postularon aquí.
  const continuidadCirculos = useMemo(() => {
    if (!circulosIds.size) return null;
    let deHS = 0, rechazados = 0, pendientes = 0;
    applications.forEach((a) => {
      const cid = a.candidate?.id;
      if (!cid || !circulosIds.has(cid)) return;
      deHS++;
      if (a.custom_answers?.seguimiento_fases?.elegibilidad === 'rejected') rechazados++;
      else pendientes++;
    });
    return {
      totalCirculos: circulosIds.size,
      deHS,
      nuevos: circulosIds.size - deHS,
      rechazados,
      pendientes,
    };
  }, [circulosIds, applications]);

  // Retención: TODA persona inactivada aparece aquí, tenga o no un motivo escrito.
  //
  // Antes solo entraban las que tenían el objeto `retiro` (13 de 28 al 2026-07-28):
  // a quien el ETL inactivó desde la columna "Estado final = INACTIVO" de la
  // matriz nunca se le creó ese objeto, así que desaparecía del tablero de
  // retención — justo la gente sobre la que hay que actuar. Ahora sale con la
  // categoría `SIN_CLASIFICAR` y su contexto de asistencia, para que se vea, se
  // entienda por qué se fue y se pueda clasificar desde la propia página.
  const retiros = useMemo(() => {
    const casos = [], enRiesgo = [];
    const porCategoria = {}, porNivel = { Junior: 0, Senior: 0, 'Activación': 0 };
    const nivelKey = (n) => /senior/i.test(n || '') ? 'Senior' : /activ/i.test(n || '') ? 'Activación' : 'Junior';
    enrollments.forEach(e => {
      const cf = e.custom_form_data || {};
      const c = e.candidate || {};
      // Las matrículas nunca elegidas son heredadas: no son retiros del programa.
      if (cf.elegido === false) return;
      const nombre = cf.nombre_completo || `${c.first_name || ''} ${c.last_name || ''}`.trim() || 'Desconocido';
      const doc = cf.cedula || c.document_number || 'S/N';
      const inactivo = cf.estado_activo === false || e.status === 'inactive';

      if (inactivo || cf.retiro) {
        const r = cf.retiro || {};
        const nivel = r.nivel || rutaActual(cf) || 'Junior';
        const categoria = r.categoria || SIN_CLASIFICAR;
        casos.push({
          id: e.id, candidate_id: c.id, nombre, doc, email: c.email || '', nivel,
          ...r,
          categoria,
          // `sinClasificar` es lo que la UI usa para pedir que se complete. No se
          // rellena el motivo con `motivo_cambio` (dice "Sin cambio de nivel" o
          // "Bajó de Senior a Junior"): eso habla del nivel, no de por qué se fue,
          // y presentarlo como motivo de retiro sería inventar un dato.
          sinClasificar: !r.categoria,
          // Sigue inactivo hoy. Un `retiro` archivado en alguien reactivado no
          // debería llegar aquí, pero si llega se ve como lo que es.
          inactivo,
          asistencia: contextoAsistencia(attendanceByCandidate[c.id]),
          excusas: excusasDe(attendanceByCandidate[c.id]),
        });
        porCategoria[categoria] = (porCategoria[categoria] || 0) + 1;
        porNivel[nivelKey(nivel)] = (porNivel[nivelKey(nivel)] || 0) + 1;
      }

      if (cf.en_riesgo) {
        enRiesgo.push({
          id: e.id, candidate_id: c.id, nombre, doc, email: c.email || '',
          situacion: cf.riesgo_situacion, canal: cf.riesgo_canal, fecha: cf.riesgo_fecha,
          ruta: rutaActual(cf), yaRetirado: !!cf.retiro,
          activo: cf.estado_activo !== false && e.status !== 'inactive',
          asistencia: contextoAsistencia(attendanceByCandidate[c.id]),
        });
      }
    });

    // Los más recientes primero; los que no tienen fecha (sin clasificar) arriba,
    // porque son los que hay que atender.
    casos.sort((a, b) => String(b.fecha || '9999').localeCompare(String(a.fecha || '9999')));

    return {
      casos, enRiesgo, porCategoria, porNivel,
      total: casos.length,
      sinClasificar: casos.filter(c => c.sinClasificar).length,
      totalRiesgo: enRiesgo.length,
    };
  }, [enrollments, attendanceByCandidate]);

  // Computed metrics
  const metrics = useMemo(() => {
    if (!applications.length) return null;

    const total = applications.length;

    // Extract seguimiento_fases from custom_answers
    const withFases = applications.map(app => {
      const ca = app.custom_answers || {};
      const fases = ca.seguimiento_fases || {};
      return {
        ...app,
        fases,
        grupoAsignado: fases.grupo_asignado || 'Sin asignar',
        puntajeTecnico: typeof fases.puntaje_tecnico === 'number' ? fases.puntaje_tecnico : null,
        puntajeEntrevista: typeof fases.puntaje_entrevista === 'number' ? fases.puntaje_entrevista : null,
        puntajeTotal: typeof fases.puntaje_total === 'number' ? fases.puntaje_total : null,
        elegibilidad: fases.elegibilidad || 'pending',
        seccionEntrevista: fases.seccion_entrevista || 'pending',
        motivoDescarte: ca.motivo_descarte || fases.motivo_descarte || 'N/A',
      };
    });

    // Elegibility
    const elegibles = withFases.filter(a => a.elegibilidad !== 'rejected');
    const noElegibles = withFases.filter(a => a.elegibilidad === 'rejected');

    // Grupo distribution
    const grupoDistribution = {};
    withFases.forEach(a => {
      const g = a.grupoAsignado;
      grupoDistribution[g] = (grupoDistribution[g] || 0) + 1;
    });

    // Those with puntaje_tecnico assigned (evaluated)
    const evaluados = withFases.filter(a => a.puntajeTecnico !== null && a.puntajeTecnico > 0);
    const avgPuntajeTecnico = evaluados.length
      ? (evaluados.reduce((sum, a) => sum + a.puntajeTecnico, 0) / evaluados.length).toFixed(1)
      : 0;

    // Those who went to interview
    const entrevistados = withFases.filter(a => a.puntajeEntrevista !== null && a.puntajeEntrevista > 0);

    // City distribution
    const cityDistribution = {};
    withFases.forEach(a => {
      const city = a.candidate?.city || 'Sin ciudad';
      cityDistribution[city] = (cityDistribution[city] || 0) + 1;
    });

    // Gender distribution
    const genderDistribution = {};
    withFases.forEach(a => {
      const g = a.candidate?.gender || 'Sin información';
      genderDistribution[g] = (genderDistribution[g] || 0) + 1;
    });

    // Gender distribution for elegibles only
    const genderDistributionElegibles = {};
    elegibles.forEach(a => {
      const g = a.candidate?.gender || 'Sin información';
      genderDistributionElegibles[g] = (genderDistributionElegibles[g] || 0) + 1;
    });

    // Education distribution
    const educationDistribution = {};
    withFases.forEach(a => {
      const ed = a.candidate?.education_level || 'Sin información';
      educationDistribution[ed] = (educationDistribution[ed] || 0) + 1;
    });

    // Age distribution (ranges)
    const ageRanges = { '40-45': 0, '46-50': 0, '51-55': 0, '56-60': 0, '61-65': 0, '66-70': 0, '71+': 0, 'Sin info': 0 };
    withFases.forEach(a => {
      const age = a.candidate?.age;
      if (!age || age === 0) {
        // Try to compute from birth_date
        if (a.candidate?.birth_date) {
          const birthDate = new Date(a.candidate.birth_date);
          const today = new Date();
          const computed = today.getFullYear() - birthDate.getFullYear();
          assignAgeRange(computed, ageRanges);
        } else {
          ageRanges['Sin info']++;
        }
      } else {
        assignAgeRange(age, ageRanges);
      }
    });

    // Status distribution
    const statusDistribution = {};
    withFases.forEach(a => {
      const s = a.status || 'unknown';
      statusDistribution[s] = (statusDistribution[s] || 0) + 1;
    });

    const reemplazos = withFases.filter(a => {
      const grupo = a.grupoAsignado || '';
      return grupo === 'Reemplazo' || grupo.toLowerCase().includes('respaldo');
    });

    // Tasa de avance (elegibles / total)
    const tasaElegibilidad = total > 0 ? ((elegibles.length / total) * 100).toFixed(1) : 0;

    // Motivos descarte distribution
    const motivosDescarteDistribution = {};
    noElegibles.forEach(a => {
      let m = a.motivoDescarte;
      if (!m || m === 'N/A') m = 'No especificado';
      motivosDescarteDistribution[m] = (motivosDescarteDistribution[m] || 0) + 1;
    });

    // Enrolled candidate IDs set (for cross-referencing)
    const enrolledCandidateIds = new Set(
      enrollments
        .filter(e => e.custom_form_data?.estado_activo === true)
        .map(e => e.candidate?.id)
        .filter(Boolean)
    );

    // Cuidadores metrics (from project_applications.custom_answers.es_cuidador)
    const isMaleG = (g) => { const s = (g || '').toLowerCase().trim(); return ['masculino', 'hombre', 'male'].some(v => s.includes(v)) || s === 'm'; };
    const isFemaleG = (g) => { const s = (g || '').toLowerCase().trim(); return ['femenino', 'mujer', 'female'].some(v => s.includes(v)) || s === 'f'; };

    const cuidadoresAll = withFases.filter(a => a.custom_answers?.es_cuidador === true);
    const cuidadoresHombres = cuidadoresAll.filter(a => isMaleG(a.candidate?.gender));
    const cuidadoresMujeres = cuidadoresAll.filter(a => isFemaleG(a.candidate?.gender));
    const cuidadoresElegidos = cuidadoresAll.filter(a => enrolledCandidateIds.has(a.candidate?.id));
    const cuidadoresNoElegidos = cuidadoresAll.filter(a => !enrolledCandidateIds.has(a.candidate?.id));

    const cuidadores = {
      total: cuidadoresAll.length,
      hombres: cuidadoresHombres.length,
      mujeres: cuidadoresMujeres.length,
      elegidos: cuidadoresElegidos.length,
      noElegidos: cuidadoresNoElegidos.length,
      hombresElegidos: cuidadoresHombres.filter(a => enrolledCandidateIds.has(a.candidate?.id)).length,
      mujeresElegidas: cuidadoresMujeres.filter(a => enrolledCandidateIds.has(a.candidate?.id)).length,
      hombresNoElegidos: cuidadoresHombres.filter(a => !enrolledCandidateIds.has(a.candidate?.id)).length,
      mujeresNoElegidas: cuidadoresMujeres.filter(a => !enrolledCandidateIds.has(a.candidate?.id)).length,
    };

    const enrolledCandidateIdsArray = [...enrolledCandidateIds];

    // Enrolled active candidates metrics
    const genderMap = {};
    socioData.forEach(s => {
      if (s.gender_identity) genderMap[s.candidate_id] = s.gender_identity;
    });

    const activeEnrollments = enrollments.filter(e => e.custom_form_data?.estado_activo === true);
    const totalEnrolledActive = activeEnrollments.length;

    const enrolledGenderDistribution = {};
    activeEnrollments.forEach(e => {
      const cid = e.candidate?.id;
      const gender = genderMap[cid] || e.candidate?.gender || 'Sin información';
      enrolledGenderDistribution[gender] = (enrolledGenderDistribution[gender] || 0) + 1;
    });

    const enrolledAgeDistribMen = { '45-50': 0, '50-55': 0, '55-60': 0, '60-65': 0, '65-70': 0, '70-75': 0 };
    const enrolledAgeDistribWomen = { '45-50': 0, '50-55': 0, '55-60': 0, '60-65': 0, '65-70': 0, '70-75': 0 };

    activeEnrollments.forEach(e => {
      const cid = e.candidate?.id;
      const genderRaw = (genderMap[cid] || e.candidate?.gender || '').toLowerCase().trim();
      const isMale = ['masculino', 'hombre', 'male'].some(v => genderRaw.includes(v)) || genderRaw === 'm';
      const isFemale = ['femenino', 'mujer', 'female'].some(v => genderRaw.includes(v)) || genderRaw === 'f';

      let age = e.candidate?.age || 0;
      if ((!age || age === 0) && e.candidate?.birth_date) {
        const birth = new Date(e.candidate.birth_date);
        const today = new Date();
        age = today.getFullYear() - birth.getFullYear();
        const mo = today.getMonth() - birth.getMonth();
        if (mo < 0 || (mo === 0 && today.getDate() < birth.getDate())) age--;
      }

      const range = getEnrolledAgeRange(age);
      if (!range) return;
      if (isMale) enrolledAgeDistribMen[range]++;
      else if (isFemale) enrolledAgeDistribWomen[range]++;
    });

    // Transiciones a lo largo del proceso formativo (desde enrollments)
    const transiciones = { ascensos: 0, descensos: 0, activacion: 0, inactivos: 0, cambiaronNivel: 0, inactivosPorGrupo: {} };
    // Distribución de seleccionados (elegidos) por ruta y estado
    const selActivos = { Senior: 0, Junior: 0, 'Activación': 0 };
    const selInactivos = { Senior: 0, Junior: 0, 'Activación': 0 };
    // Acumulado de la Estrategia de Activación: cuántas personas pasaron por ella
    // ALGUNA VEZ. Es una cifra histórica, no un grupo de hoy — ver el comentario
    // del bloque `activacion` más abajo.
    const activacion = { total: 0, activos: 0, inactivos: 0, pct: 0 };
    let totalElegidos = 0;
    // Certificables: activos con el "Total ponderado" de la matriz ≥ 70%. Ese
    // total es la nota OFICIAL (decisión del usuario, 2026-10-30) y NO el que
    // calcula src/lib/asistencia.js: el Excel pondera 40/45/15 más bonos de
    // mentorías, recuperación y tareas, y hasta abonos a mano. Lo copian a
    // `custom_form_data.total_ponderado` upload_asistencia.mjs y, para Junior x
    // Círculos, upload_junior_circulos.mjs --solo-ponderados. Va por ruta REAL
    // (no rutaKPI) para que Junior x Círculos se vea aparte.
    const certificables = { total: 0, conPonderado: 0, porRuta: {}, umbral: Math.round(UMBRAL_CERTIFICACION * 100) };
    enrollments.forEach(e => {
      const cf = e.custom_form_data || {};
      if (cf.elegido === false) return; // nunca elegido → no cuenta
      const activo = cf.estado_activo !== false && e.status !== 'inactive';
      const cambio = cf.cambio_nivel || '';
      const ruta = cf.ruta_asignada || 'Sin asignar';
      // Los grupos derivados se suman a su ruta base: 'Junior x Círculos' cuenta
      // como Junior. Sin esto la guarda `in selActivos` los descartaría en
      // silencio y las tarjetas dejarían de sumar `totalElegidos`.
      const rutaKpi = rutaKPI(ruta);
      totalElegidos++;
      if (rutaKpi in selActivos) (activo ? selActivos : selInactivos)[rutaKpi]++;
      if (activo && cf.total_ponderado != null) {
        certificables.conPonderado++;
        // Tolerancia por flotantes: el Excel puede guardar 0.7 como 0.69999…
        if (cf.total_ponderado >= UMBRAL_CERTIFICACION - 1e-9) {
          certificables.total++;
          certificables.porRuta[ruta] = (certificables.porRuta[ruta] || 0) + 1;
        }
      }

      // La Estrategia de Activación fue una fase de ARRANQUE, no un grupo
      // permanente: sus 20 personas migraron a Junior el 23/07 y hoy nadie
      // tiene `ruta_asignada = 'Activación'`. Por eso el acumulado se lee del
      // HISTORIAL de fases y no de la ruta actual, que daría 0.
      //
      // `cambio_nivel` no basta como única señal: al inactivar a alguien se pisa
      // con "Inactivo" y se perderían las 4 personas que pasaron por Activación
      // y luego se retiraron. Se usa como respaldo para quien no tenga historial.
      if (fasesDeMatricula(cf).some(f => f.ruta === 'Activación') || /activación/i.test(cambio)) {
        activacion.total++;
        if (activo) activacion.activos++; else activacion.inactivos++;
      }

      if (!activo) {
        transiciones.inactivos++;
        transiciones.inactivosPorGrupo[ruta] = (transiciones.inactivosPorGrupo[ruta] || 0) + 1;
      } else {
        if (/Ascendió/i.test(cambio)) transiciones.ascensos++;
        else if (/Descendió/i.test(cambio)) transiciones.descensos++;
      }
    });
    transiciones.cambiaronNivel = transiciones.ascensos + transiciones.descensos;
    // Las dos tarjetas que hablan de Activación leen el mismo acumulado, para que
    // no muestren cifras distintas de lo mismo.
    transiciones.activacion = activacion.total;
    activacion.pct = totalElegidos ? Math.round((activacion.total / totalElegidos) * 100) : 0;

    const totalInactivos = selInactivos.Senior + selInactivos.Junior + selInactivos['Activación'];
    const seleccionados = {
      activos: selActivos,
      inactivos: selInactivos,
      totalActivos: selActivos.Senior + selActivos.Junior + selActivos['Activación'],
      totalInactivos,
      totalElegidos,
      // Tasa de deserción: sobre el total de seleccionados, que es el universo
      // que pudo desertar. Es el porcentaje que va en la tarjeta de deserción.
      pctDesercion: totalElegidos ? Math.round((totalInactivos / totalElegidos) * 100) : 0,
      certificables,
    };

    // Funnel: Postulados → Elegibles → distribución de seleccionados (Junior incl. Activación, Senior)
    //
    // Junior y Senior NO son pasos consecutivos: son las dos ramas en que se
    // reparten los elegibles. Por eso las dos declaran `base` = elegibles y no
    // se dejan medir contra la fila anterior, que es lo que hace el gráfico por
    // defecto: así Senior salía como % de Junior, un número que no significa
    // nada (y que empeoraba cuanto más creciera Junior).
    const funnelData = [
      { name: 'Postulados', value: total, color: '#7c3aed' },
      { name: 'Elegibles', value: elegibles.length, color: '#0d9488' },
      { name: 'Junior', label: 'Junior (incl. Activación)', value: selActivos.Junior + selActivos['Activación'], base: elegibles.length, color: '#7c3aed' },
      { name: 'Senior', value: selActivos.Senior, base: elegibles.length, color: '#0d9488' },
    ];

    return {
      total,
      transiciones,
      seleccionados,
      activacion,
      elegibles: elegibles.length,
      noElegibles: noElegibles.length,
      evaluados: evaluados.length,
      entrevistados: entrevistados.length,
      reemplazos: reemplazos.length,
      avgPuntajeTecnico,
      tasaElegibilidad,
      grupoDistribution,
      cityDistribution,
      genderDistribution,
      genderDistributionElegibles,
      educationDistribution,
      ageRanges,
      funnelData,
      statusDistribution,
      motivosDescarteDistribution,
      withFases,
      enrolledGenderDistribution,
      enrolledAgeDistribMen,
      enrolledAgeDistribWomen,
      totalEnrolledActive,
      cuidadores,
      enrolledCandidateIdsArray,
    };
  }, [applications, enrollments, socioData]);

  // Update an application's custom_answers
  const updateApplication = async (applicationId, updatedCustomAnswers) => {
    const { error: updateErr } = await supabase
      .from('project_applications')
      .update({ custom_answers: updatedCustomAnswers })
      .eq('id', applicationId);

    if (updateErr) throw updateErr;
    await fetchData();
  };

  // Update enrollment (ruta_asignada, estado_activo, status)
  const updateEnrollment = async (enrollmentId, updates) => {
    const current = enrollments.find(e => e.id === enrollmentId);
    if (!current) throw new Error('Enrollment no encontrado');

    const payload = {};

    if (updates.custom_form_data !== undefined) {
      payload.custom_form_data = {
        ...(current.custom_form_data || {}),
        ...updates.custom_form_data,
      };
    }
    if (updates.status !== undefined) payload.status = updates.status;

    const { error: updateErr } = await supabase
      .from('program_enrollments')
      .update(payload)
      .eq('id', enrollmentId);

    if (updateErr) throw updateErr;
    await fetchData();
  };

  return { applications, enrollments, project, cohort, metrics, formationProgress, attendanceByCandidate, groupAttendance, asistenciaSinCargar, retiros, continuidadCirculos, circulosIds, loading, error, updateApplication, updateEnrollment, refetch: fetchData };
}

function getEnrolledAgeRange(age) {
  if (!age || age < 45) return null;
  if (age < 50) return '45-50';
  if (age < 55) return '50-55';
  if (age < 60) return '55-60';
  if (age < 65) return '60-65';
  if (age < 70) return '65-70';
  if (age <= 75) return '70-75';
  return null;
}

function assignAgeRange(age, ranges) {
  if (age >= 40 && age <= 45) ranges['40-45']++;
  else if (age >= 46 && age <= 50) ranges['46-50']++;
  else if (age >= 51 && age <= 55) ranges['51-55']++;
  else if (age >= 56 && age <= 60) ranges['56-60']++;
  else if (age >= 61 && age <= 65) ranges['61-65']++;
  else if (age >= 66 && age <= 70) ranges['66-70']++;
  else if (age >= 71) ranges['71+']++;
  else ranges['Sin info']++;
}
