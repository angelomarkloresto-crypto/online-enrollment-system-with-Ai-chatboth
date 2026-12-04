const JHS_GRADE_OPTIONS_BY_TYPE = {
  New: ["7"],
  Old: ["8", "9", "10"],
  Returning: ["7", "8", "9", "10"],
};

const SHS_GRADE_OPTIONS_BY_TYPE = {
  New: ["11"],
  Old: ["11", "12"],
  Returning: ["11", "12"],
};

const SHS_COVERAGE_BY_TYPE = {
  New: ["all_grade_levels"],
  Old: ["all_grade_levels", "shs_second_semester"],
  Returning: ["all_grade_levels", "shs_second_semester"],
};

export function periodMatchesGrade(period, gradeLevel, semester) {
  const grade = Number(gradeLevel);
  if (period?.status && period.status !== "Open") return false;
  if (period.coverage === "all_grade_levels") {
    return grade >= 7 && grade <= 10
      ? !semester
      : (grade === 11 || grade === 12) && semester === "1st sem";
  }
  return period.coverage === "shs_second_semester"
    && (grade === 11 || grade === 12)
    && semester === "2nd sem";
}

export function resolveEnrollmentPeriod(activePeriods, gradeLevel, semester) {
  const matches = (Array.isArray(activePeriods) ? activePeriods : [])
    .filter((period) => periodMatchesGrade(period, gradeLevel, semester));
  return {
    period: matches.length === 1 ? matches[0] : null,
    matchCount: matches.length,
  };
}

export function getStudentGradeOptions(studentType, schoolLevel, activePeriods = []) {
  if (!studentType) return [];

  if (schoolLevel === "SHS") {
    const grades = SHS_GRADE_OPTIONS_BY_TYPE[studentType] ?? [];
    const coverages = SHS_COVERAGE_BY_TYPE[studentType] ?? [];
    const semesterOptions = ["1st sem", "2nd sem"];
    return grades.flatMap((grade) => semesterOptions
      .filter((semester) => {
        const resolved = resolveEnrollmentPeriod(activePeriods, grade, semester);
        return resolved.matchCount === 1
          && coverages.includes(resolved.period.coverage);
      })
      .map((semester) => ({ grade, semester })));
  }

  return (JHS_GRADE_OPTIONS_BY_TYPE[studentType] ?? [])
    .filter((grade) => resolveEnrollmentPeriod(activePeriods, grade, "").matchCount === 1)
    .map((grade) => ({ grade }));
}

export function getEnrollmentPeriodOptions(period) {
  const candidates = Array.isArray(period?.eligible_options)
    ? period.eligible_options
    : period?.eligible_grade_level
      ? [{
          grade_level: period.eligible_grade_level,
          semester: period.eligible_semester ?? null,
        }]
      : [];

  return candidates
    .map((option) => ({
      grade_level: Number(option.grade_level),
      semester: option.semester || null,
    }))
    .filter((option) => Number.isInteger(option.grade_level)
      && option.grade_level >= 7
      && option.grade_level <= 12
      && periodMatchesGrade(period, option.grade_level, option.semester));
}
