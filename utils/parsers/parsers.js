import * as cheerio from 'cheerio';

const parseSelectOptions = (html, selector) => {
  const $ = cheerio.load(html);
  const items = [];

  $(`${selector} option`).each((_, el) => {
    const id = $(el).attr('value')?.trim();
    const name = $(el).text().trim();

    if (!id || !name) return;
    if (name.startsWith('--')) return;

    items.push({ id, name });
  });

  return items;
};

const parseLessonDiv = ($, lessonDiv, meta) => {
  const inner = $(lessonDiv).find('[data-toggle="popover"]').first();

  if (!inner.length) return null;

  const shortHtml = inner.html() || '';
  const shortText = inner.text().replace(/\s+/g, ' ').trim();

  const title = inner.attr('title')?.trim() || '';
  const content = inner.attr('data-content')?.trim() || '';

  const lines = content
    .split(/<br\s*\/?>/i)
    .map(line => line.replace(/<[^>]*>/g, '').trim())
    .filter(Boolean);

  const subjectFull = lines[0] || null;
  const roomFull = lines[1] || null;
  const groupFull = lines[2] || null;
  const teacherFull = lines[3] || null;
  const addedAt = lines[4] || null;

  const roomShort = $(inner).find('strong').last().text().replace(/\s+/g, ' ').trim() || null;
  const teacherShort = $(inner).find('i').text().replace(/\s+/g, ' ').trim() || null;

  return {
    ...meta,
    title,
    shortText,
    shortHtml,
    subjectFull,
    roomFull,
    groupFull,
    teacherFull,
    addedAt,
    roomShort,
    teacherShort,
  };
};

const parseScheduleTable = (html) => {
  const $ = cheerio.load(html);
  const table = $('#timeTable');

  if (!table.length) {
    throw new Error('Schedule table #timeTable not found');
  }

  const rows = table.find('tr').toArray();
  const result = [];
  let currentDay = null;
  let currentDates = [];

  for (const row of rows) {
    const $row = $(row);

    const dayHeader = $row.find('th.headday').first();
    const hasDateHeaders = $row.find('th.headdate').length > 0;
    const hasLessonHeader = $row.find('th.headcol').length > 0;

    if (dayHeader.length && hasDateHeaders) {
      currentDay = dayHeader.text().replace(/\s+/g, ' ').trim();
      currentDates = $row.find('th.headdate div').map((_, el) => {
        return $(el).text().replace(/\s+/g, ' ').trim();
      }).get();
      continue;
    }

    if (!hasLessonHeader || !currentDay || currentDates.length === 0) {
      continue;
    }

    const lessonName = $row.find('th.headcol .lesson').text().replace(/\s+/g, ' ').trim();
    const start = $row.find('th.headcol .start').text().replace(/\s+/g, ' ').trim();
    const end = $row.find('th.headcol .end').text().replace(/\s+/g, ' ').trim();

    const dataCells = $row.find('td').toArray();

    dataCells.forEach((cell, index) => {
      const date = currentDates[index] || null;
      const $cell = $(cell);

      const lessonBlocks = $cell.find('div[class^="lesson-"], div[class*=" lesson-"]').toArray();

      if (!lessonBlocks.length) {
        return;
      }

      lessonBlocks.forEach(block => {
        const parsed = parseLessonDiv($, block, {
          day: currentDay,
          date,
          pair: lessonName,
          start,
          end,
        });

        if (parsed) {
          result.push(parsed);
        }
      });
    });
  }

  return result;
};

export { parseSelectOptions, parseScheduleTable, parseLessonDiv };
