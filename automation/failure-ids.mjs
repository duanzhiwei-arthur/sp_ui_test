const safeId = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value)
  ? value : Number.isSafeInteger(value) && value >= 0 ? String(value) : null;
const cleanIds = values => [...new Set(values.map(safeId).filter(Boolean))].slice(0, 20);

export function collectFailureIds(result, generationEvidence) {
  const records = generationEvidence?.records ?? [];
  const taskIds = records.map(row => row.taskId);
  const traceIds = records.flatMap(row => row.traceIds ?? []);
  try {
    const attachment = result?.attachments?.find(item => item.name === 'run-assets'
      && typeof item.body === 'string' && item.body.length < 350_000);
    if (attachment) {
      const audit = JSON.parse(Buffer.from(attachment.body, 'base64').toString('utf8'));
      const start = Date.parse(result.startTime);
      const end = start + result.duration;
      const requests = (audit.generationRequests ?? []).filter(row =>
        Date.parse(row.at) >= start && Date.parse(row.at) <= end);
      // These IDs belong to the current attempt's passive collector. List them
      // independently because concurrent requests may have several trace IDs.
      if (requests.length) {
        taskIds.push(...(audit.taskIds ?? []), ...(audit.assets ?? []).map(row => row.taskId));
        traceIds.push(...requests.map(row => row.traceId), ...(audit.assets ?? []).map(row => row.traceId));
      }
    }
  } catch { /* Optional evidence must not prevent result delivery. */ }
  return { taskIds: cleanIds(taskIds), traceIds: cleanIds(traceIds) };
}

export function withFailureIds(card, summary = {}) {
  if (!card) return card;
  const reviews = summary.recheck?.cases ?? [];
  const attempts = [];
  for (const review of reviews) {
    attempts.push({ title: review.title, phase: '首次失败', detail: review.firstFailure });
    if (review.finalStatus !== 'passed-on-recheck') {
      attempts.push({ title: review.title, phase: '复核失败或未完成', detail: review.secondFailure });
    }
  }
  for (const row of summary.caseResults ?? []) {
    if (['passed', 'skipped'].includes(row.status) || reviews.some(review => review.title === row.title)) continue;
    attempts.push({ title: row.title, phase: '首次失败', detail: summary.failureDetails?.find(detail => detail.title === row.title) });
  }
  if (!attempts.length) return card;
  const escape = value => String(value).replace(/[&<>*`_\[\]]/g, character => `&#${character.charCodeAt(0)};`);
  const elements = attempts.map(({ title, phase, detail }) => {
    const ids = detail?.failureIds ?? collectFailureIds(null, detail?.generationEvidence);
    return { tag: 'markdown', content: `**${escape(title)} · ${phase}**\nTask ID  ${cleanIds(ids.taskIds ?? []).join('、') || '未采集'}\nTrace ID  ${cleanIds(ids.traceIds ?? []).join('、') || '未采集'}` };
  });
  if (card.body?.elements) return { ...card, body: { ...card.body, elements: [...elements, ...card.body.elements] } };
  return { ...card, elements: [...elements, ...(card.elements ?? [])] };
}
