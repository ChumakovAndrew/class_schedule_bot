import axios from 'axios';
import * as cheerio from 'cheerio';

import { parseScheduleTable, parseSelectOptions } from './parsers/parsers.js';

const BASE_URL = 'https://osvita.knutd.edu.ua';
const STUDENT_TIMETABLE_PATH = '/time-table/student';

async function getInitialPage() {
  const response = await axios.get(`${BASE_URL}${STUDENT_TIMETABLE_PATH}`, {
    headers: {
      'User-Agent': 'Mozilla/5.0',
    },
  });

  const html = response.data;
  const $ = cheerio.load(html);

  const csrf = $('input[name="_csrf-frontend"]').val();
  if (!csrf) {
    throw new Error('CSRF token not found');
  }

  const setCookie = response.headers['set-cookie'] || [];
  const cookies = setCookie.map(cookie => cookie.split(';')[0]).join('; ');

  return { csrf, cookies, html };
}

async function postFilterForm({
  csrf,
  cookies,
  facultyId,
  course,
  groupId = '',
  studentId = '',
}) {
  const form = new URLSearchParams({
    '_csrf-frontend': csrf,
    'TimeTableForm[facultyId]': String(facultyId),
    'TimeTableForm[course]': String(course),
    'TimeTableForm[groupId]': String(groupId),
    'TimeTableForm[studentId]': String(studentId),
  });

  const response = await axios.post(
    `${BASE_URL}${STUDENT_TIMETABLE_PATH}?type=0`,
    form.toString(),
    {
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        'Cookie': cookies,
        'User-Agent': 'Mozilla/5.0',
        'Referer': `${BASE_URL}${STUDENT_TIMETABLE_PATH}`,
        'Origin': BASE_URL,
        'X-Requested-With': 'XMLHttpRequest',
      },
    }
  );

  return response.data;
}

async function getFaculties() {
  const session = await getInitialPage();

  return parseSelectOptions(session.html, '#timetableform-facultyid');
}

async function getGroupsByFacultyAndCourse({ facultyId, course }) {
  const session = await getInitialPage();
  const html = await postFilterForm({
    ...session,
    facultyId,
    course,
  });

  return parseSelectOptions(html, '#timetableform-groupid');
}

async function getStudentsByGroup({ facultyId, course, groupId }) {
  const session = await getInitialPage();
  const html = await postFilterForm({
    ...session,
    facultyId,
    course,
    groupId,
  });

  return parseSelectOptions(html, '#timetableform-studentid');
}

async function getSchedule({ facultyId, course, groupId, studentId }) {
  const session = await getInitialPage();
  const html = await postFilterForm({
    ...session,
    facultyId,
    course,
    groupId,
    studentId,
  });

  return {
    html,
    lessons: parseScheduleTable(html),
  };
}

export {
  getFaculties,
  getGroupsByFacultyAndCourse,
  getInitialPage,
  getSchedule,
  getStudentsByGroup,
  postFilterForm,
};
