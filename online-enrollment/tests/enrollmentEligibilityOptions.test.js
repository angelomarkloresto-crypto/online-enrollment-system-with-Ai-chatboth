import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  getEnrollmentPeriodOptions,
  getStudentGradeOptions,
  resolveEnrollmentPeriod,
} from "../src/utils/enrollmentEligibilityOptions.js";

const activePeriods = [
  { coverage: "all_grade_levels" },
  { coverage: "shs_second_semester" },
];

test("Old SHS options include both grades and only semesters covered by active periods", () => {
  assert.deepEqual(getStudentGradeOptions("Old", "SHS", activePeriods), [
    { grade: "11", semester: "1st sem" },
    { grade: "11", semester: "2nd sem" },
    { grade: "12", semester: "1st sem" },
    { grade: "12", semester: "2nd sem" },
  ]);
});

test("JHS options have no semester and preserve Old and Returning grade ranges", () => {
  assert.deepEqual(getStudentGradeOptions("Old", "JHS", activePeriods), [
    { grade: "8" },
    { grade: "9" },
    { grade: "10" },
  ]);
  assert.deepEqual(getStudentGradeOptions("Returning", "JHS", activePeriods), [
    { grade: "7" },
    { grade: "8" },
    { grade: "9" },
    { grade: "10" },
  ]);
  assert.deepEqual(getStudentGradeOptions("Returning", "JHS", [
    { coverage: "shs_second_semester" },
  ]), []);
});

test("New SHS options remain Grade 11 first semester and disappear without that period", () => {
  assert.deepEqual(getStudentGradeOptions("New", "SHS", activePeriods), [
    { grade: "11", semester: "1st sem" },
  ]);
  assert.deepEqual(getStudentGradeOptions("New", "SHS", [{ coverage: "shs_second_semester" }]), []);
});

test("period-list options reject grades and semesters outside period coverage", () => {
  assert.deepEqual(getEnrollmentPeriodOptions({
    coverage: "all_grade_levels",
    eligible_options: [
      { grade_level: 8, semester: null },
      { grade_level: 11, semester: "1st sem" },
      { grade_level: 11, semester: "2nd sem" },
    ],
  }), [
    { grade_level: 8, semester: null },
    { grade_level: 11, semester: "1st sem" },
  ]);
  assert.deepEqual(getEnrollmentPeriodOptions({
    coverage: "shs_second_semester",
    eligible_grade_level: 12,
    eligible_semester: "2nd sem",
  }), [{ grade_level: 12, semester: "2nd sem" }]);
});

test("multiple matching open periods are ambiguous and never selected arbitrarily", () => {
  const periods = [
    { enrollment_period_id: 10, status: "Open", coverage: "all_grade_levels" },
    { enrollment_period_id: 11, status: "Open", coverage: "all_grade_levels" },
  ];

  assert.deepEqual(resolveEnrollmentPeriod(periods, 8, ""), {
    period: null,
    matchCount: 2,
  });
  assert.deepEqual(getStudentGradeOptions("Returning", "JHS", periods), []);
  assert.deepEqual(resolveEnrollmentPeriod([
    { enrollment_period_id: 10, status: "Open", coverage: "all_grade_levels" },
  ], 8, ""), {
    period: { enrollment_period_id: 10, status: "Open", coverage: "all_grade_levels" },
    matchCount: 1,
  });
});

test("both enrollment UIs use the shared options and Returning submission classification", async () => {
  const [registerSource, formSource] = await Promise.all([
    readFile(new URL("../src/pages/student/StudentRegister.jsx", import.meta.url), "utf8"),
    readFile(new URL("../src/pages/student/EnrollmentForm.jsx", import.meta.url), "utf8"),
  ]);

  assert.match(registerSource, /getStudentGradeOptions\(selected, schoolLevel, activePeriods\)/);
  assert.match(formSource, /get_enrollment_periods\.php\?student_type=Returning/);
  assert.match(formSource, /getEnrollmentPeriodOptions\(period\)/);
  assert.match(formSource, /student_type:\s*"Returning"/);
});
