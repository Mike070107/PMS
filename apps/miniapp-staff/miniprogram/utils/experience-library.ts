import type { RepairExperienceBlock, RepairExperienceNoteSummary, RepairExperienceSharingOptions } from '@pms/shared-types';

export type ExperienceCommunity = RepairExperienceSharingOptions['communities'][number];
export function experienceScope(note: RepairExperienceNoteSummary): string {
  if (note.visibility === 'private') return '仅我可见';
  if (!note.visibility || note.visibility === 'legacy') return '旧版共享';
  const names = note.communityNames || [];
  const communities = names.slice(0, 2).join('、') + (names.length > 2 ? ` +${names.length - 2}` : '');
  const types = note.repairTypeLabels || [];
  return `${communities || '已发布'} · ${types.length ? types.slice(0, 2).join('、') + (types.length > 2 ? ` +${types.length - 2}` : '') : '不限工种'}`;
}
export function experienceTypes(communities: ExperienceCommunity[]) {
  const types = new Map<string, { value: string; label: string }>();
  for (const community of communities) for (const type of community.repairTypes) types.set(type.value, type);
  return Array.from(types.values());
}
export function experienceRow(note: RepairExperienceNoteSummary) {
  return { ...note, scopeText: experienceScope(note), authorText: note.createdByName || note.updatedByName || '作者', updatedText: (note.updatedAt || '').slice(0, 16).replace('T', ' ') };
}
export function experienceError(error: any, fallback: string): string {
  return String(error?.message || error?.errMsg || fallback);
}
export function experienceCancelled(error: any): boolean { return /cancel/i.test(String(error?.errMsg || error?.message || '')); }

/** 不限document类型：旧段落HTML同样不能交给原生editor扁平化。 */
export function experienceHasTable(blocks: RepairExperienceBlock[]): boolean {
  return blocks.some((block) => /<table\b/i.test(String(block.html || '')));
}

/** 仅阅读副本添加展示样式；原始blocks完全不变，ACL保存仍用原始HTML。安全HTML由服务端统一清洗。 */
export function experienceTablePresentation(source: string): { html: string; tableMinWidth: string } {
  let maxWidth = 260;
  const html = source.replace(/<table\b[^>]*>[\s\S]*?<\/table\s*>/gi, (table) => {
    let columns = 1;
    for (const row of table.match(/<tr\b[^>]*>[\s\S]*?<\/tr\s*>/gi) || []) {
      let count = 0;
      for (const cell of row.match(/<t[dh]\b[^>]*>/gi) || []) {
        const span = cell.match(/\bcolspan\s*=\s*["']?(\d+)/i);
        count += span ? Math.min(20, Math.max(1, Number(span[1]))) : 1;
      }
      columns = Math.max(columns, Math.min(20, count));
    }
    const width = Math.max(260, columns * 120); maxWidth = Math.max(maxWidth, width);
    return table.replace(/<table\b[^>]*>/i, `<table style="border-collapse:collapse;table-layout:auto;min-width:${width}px;font-size:16px;color:#1f334a;">`)
      .replace(/<(th|td)\b([^>]*)>/gi, (_match, tag: string, attrs: string) => {
        const safeAttrs = attrs.replace(/\sstyle\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '');
        const header = tag.toLowerCase() === 'th' ? 'background:#edf4fa;font-weight:700;' : '';
        return `<${tag}${safeAttrs} style="border:1px solid #d6e1ec;padding:10px 12px;vertical-align:top;min-width:96px;white-space:normal;word-break:break-word;${header}">`;
      });
  });
  return { html, tableMinWidth: `${maxWidth}px` };
}

export type ArticleKind = 'paragraph'|'heading'|'table'|'image'|'video'|'original';
let serial = 0;
export function articlePart(kind: ArticleKind, text = '', rows: string[][] = []) {
  return { id: 'part-' + (++serial), kind, text, rows, cols: rows[0]?.length || 0 };
}
export type ArticlePart = ReturnType<typeof articlePart>;
function encode(text:string) {
  return text.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/\n/g,'<br />');
}
function decode(text:string) {
  return text.replace(/<br\s*\/?>/gi,'\n').replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&quot;/g,'"').replace(/&#39;/g,"'").replace(/&nbsp;/g,' ').replace(/&amp;/g,'&');
}
export function articleHtml(parts: ArticlePart[]) {
  return parts.map(({kind,text,rows}) => {
    if (kind === 'original') return text;
    if (kind === 'table') return '<table><tbody>'+rows.map((row,i) => {
      const tag = i ? 'td' : 'th';
      return '<tr>'+row.map(c=>'<'+tag+'><p>'+encode(c)+'</p></'+tag+'>').join('')+'</tr>';
    }).join('')+'</tbody></table>';
    if (!text.trim()) return '';
    if (kind === 'image') return '<img src="'+encode(text)+'" />';
    if (kind === 'video') return '<video controls="controls" preload="none" playsinline="playsinline" src="'+encode(text)+'"></video>';
    return kind === 'heading' ? '<h2>'+encode(text)+'</h2>' : '<p>'+encode(text)+'</p>';
  }).join('');
}

// 只改写能完整识别的简单结构。含合并单元格、复杂样式等内容按原文保留。
export function articleParts(html: string): ArticlePart[] {
  const list:ArticlePart[]=[];
  const re=/<table\b[^>]*>[\s\S]*?<\/table>|<video\b[^>]*><\/video>|<img\s+src="[^"]+"\s*\/?>|<(h2|p)>(?:[^<]|<br\s*\/?>)*<\/\1>/gi;
  let at=0, m:RegExpExecArray|null;
  while ((m=re.exec(html))) {
    if (html.slice(at,m.index).trim()) {
      // 不切开富文本列表或嵌套的元素
      return [articlePart('original',html)];
    }
    at=re.lastIndex;
    const raw=m[0];
    if (m[1]) list.push(articlePart(m[1]==='h2'?'heading':'paragraph',decode(raw.replace(/^<\w+>|<\/\w+>$/g,''))));
    else if (/^<table/i.test(raw)) {
      const rows = (raw.match(/<tr>[\s\S]*?<\/tr>/gi)||[]).map(tr=>
        (tr.match(/<t[dh]>[\s\S]*?<\/t[dh]>/gi)||[]).map(c=>decode(c.replace(/^<t[dh]>(?:<p>)?|(?:<\/p>)?<\/t[dh]>$/gi,''))));
      const part=articlePart('table','',rows);
      const simple=(s:string)=>s.replace(/<\/?(?:tbody|thead|p)>/g,'').replace(/<br\s*\/?>/g,'\n');
      list.push(rows.length && part.cols && rows.every(row=>row.length===part.cols) &&
        simple(articleHtml([part]))===simple(raw) ? part : articlePart('original',raw));
    } else {
      const url=raw.match(/\bsrc="([^"]+)"/i)?.[1];
      list.push(url ? articlePart(/^<video/i.test(raw)?'video':'image',decode(url)) : articlePart('original',raw));
    }
  }
  if (html.slice(at).trim()) return [articlePart('original',html)];
  return list;
}

export function articleSections(html:string) {
  return html.split(/(<video\b[^>]*><\/video>|<table\b[^>]*>[\s\S]*?<\/table>)/gi).filter(Boolean).map(raw=>{
    const src = /^<video\b/i.test(raw) && raw.match(/\bsrc="([^"]+)"/i)?.[1];
    return src ? {video:decode(src),html:'',hasTable:false,tableMinWidth:'100%'} :
      {video:'',hasTable:/^<table\b/i.test(raw),...experienceTablePresentation(raw)};
  });
}
