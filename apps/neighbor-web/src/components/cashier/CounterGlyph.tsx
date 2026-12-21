import type { ReactNode } from 'react';

type Project = 'wy' | 'bw' | 'garage' | 'pk' | 'ac';
const marks:Record<Project,ReactNode> = {
  wy: <><path fill="#376393" d="M6 38V11l17-6v33z"/><path fill="#78a5c8" d="M23 14h13v24H23z"/><path d="M11 15h2m4-2h2m-8 8h2m4-2h2m-8 8h2m4-2h2m8-5h4m-4 6h4" stroke="#fff" strokeWidth="2.4"/><path fill="#ecbf6a" d="M14 31h5v7h-5z"/><path d="M4 38h36" stroke="#274867" strokeWidth="2" strokeLinecap="round"/><circle cx="36" cy="31" r="5" fill="#43a285"/></>,
  bw: <><rect x="5" y="4" width="30" height="30" rx="7" fill="#207c81"/><path d="M16 27V12h6a5 5 0 0 1 0 10h-6" fill="none" stroke="#fff" strokeWidth="4" strokeLinejoin="round" strokeLinecap="round"/><path d="M9 38h28" stroke="#28636c" strokeWidth="3" strokeLinecap="round"/><rect x="30" y="24" width="8" height="14" rx="2" fill="#edb047"/><path d="M30 28h8m-8 5h8" stroke="#fff" strokeWidth="2"/></>,
  garage: <><path fill="#ad6429" d="M5 17 22 7l17 10v20H5z"/><path fill="none" stroke="#e29a40" strokeWidth="4" strokeLinecap="round" strokeLinejoin="round" d="M3 17 22 6l19 11"/><path fill="#fff2d8" d="M10 19h24v18H10z"/><path stroke="#d5ac77" strokeWidth="2" d="M10 23h24M10 27h24"/><path fill="#365474" d="m13 33 3-5h12l3 5v5H13z"/><path stroke="white" strokeWidth="2" d="M15 35h3m8 0h3"/></>,
  pk: <><path fill="#3367ac" d="m6 24 5-12q1-3 5-3h12q4 0 5 3l5 12v11H6z"/><path fill="#d5eeff" d="m11 22 4-9h14l4 9z"/><rect x="4" y="22" width="36" height="13" rx="5" fill="#5089ce"/><path stroke="#284970" strokeWidth="5" strokeLinecap="round" d="M10 34v2m24-2v2"/><path stroke="#fff" strokeWidth="3" strokeLinecap="round" d="M10 27h4m16 0h4"/><path stroke="#284970" strokeWidth="3" d="M18 31h8"/><path stroke="#32629f" strokeWidth="3" strokeLinecap="round" d="M4 19h4m28 0h4"/></>,
  ac: <><rect x="3" y="9" width="38" height="27" rx="5" fill="#334f75"/><path fill="#50779f" d="M3 28q9-7 19-2t19 0v5q0 5-5 5H8q-5 0-5-5z"/><rect x="9" y="16" width="10" height="7" rx="1.5" fill="#f5d394"/><path stroke="white" strokeWidth="1.8" strokeLinecap="round" fill="none" d="M26 18q3 3 0 6m4-9q5 6 0 12m4-14q6 8 0 16M9 29h9"/></>,
};
export default function CounterGlyph({kind}:{kind:Project}){
  return <svg className="counter-glyph" viewBox="0 0 44 44" width="38" height="38" aria-hidden="true">{marks[kind]}</svg>;
}
