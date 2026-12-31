// All result-card variants share one footer. Other panels (case groups, cookies)
// and the failure identifiers at the top stay independent.
export function appendRunDetail(card, content) {
  if (!card || !content) return card;
  const elements = card.body?.elements ?? card.elements ?? [];
  const footer = elements.at(-1);
  const section = { tag: 'markdown', content };
  const updated = footer?.element_id === 'runDetails'
    ? [...elements.slice(0, -1), { ...footer, elements: [...footer.elements, section] }]
    : [...elements, {
        tag: 'collapsible_panel', element_id: 'runDetails', expanded: false,
        header: { title: { tag: 'plain_text', content: '运行详情（点击展开）' } },
        elements: [section]
      }];
  return card.body?.elements
    ? { ...card, body: { ...card.body, elements: updated } }
    : { ...card, elements: updated };
}
