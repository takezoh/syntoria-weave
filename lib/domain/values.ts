import type { ActionStatus, PerspectiveFilter } from '../data/types';

type Mutable<T> = { -readonly [Key in keyof T]: T[Key] };

export class ActionError extends Error {
  constructor(public code: string, message: string, public status = 400, public details: Readonly<Record<string, unknown>> = {}) { super(message); }
}
export function fail(code:string,message:string,status=400,details:Readonly<Record<string,unknown>>={}):never {throw new ActionError(code,message,status,details);}
export function object(value:unknown):Record<string,unknown> {if(!value||typeof value!=='object'||Array.isArray(value))fail('invalid_input','入力の形式が不正です。');return value as Record<string,unknown>;}
export function exact(o:Readonly<Record<string,unknown>>,keys:readonly string[]) {if(Object.keys(o).some(k=>!keys.includes(k)))fail('invalid_input','未知の入力項目があります。');}
/** Catalog names follow the current required-name contract. */
export function catalogName(v:unknown) {return text(v,200);}
export function text(v:unknown,max=200) {if(typeof v!=='string'||!v.trim()||v.length>max)fail('invalid_input','文字列の入力を確認してください。');return v.trim();}
/** Caller-controlled context is preserved exactly, including empty text and whitespace. */
export function description(v:unknown):string {if(typeof v!=='string'||v.length>65536)fail('invalid_input','説明は65536文字以内の文字列で指定してください。');return v;}
export function actionTitle(v:unknown) {return text(v,200);}
export function id(v:unknown) {const s=text(v,80);if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(s))fail('invalid_input','IDが不正です。');return s;}
export function zone(v:unknown) {const s=text(v,100);try{new Intl.DateTimeFormat('en',{timeZone:s}).format(0);}catch{fail('invalid_input','タイムゾーンが不正です。');}return s;}
export function instant(v:unknown):string|null {if(v===null)return null;const s=text(v,100);const day=s.slice(0,10);if(!Number.isFinite(Date.parse(day+'T00:00:00Z'))||new Date(day+'T00:00:00Z').toISOString().slice(0,10)!==day)fail('invalid_input','日付が不正です。');if(!/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d{1,3})?)?(Z|[+-]\d\d:\d\d)$/.test(s)||!Number.isFinite(Date.parse(s)))fail('invalid_input','日時にはタイムゾーンを含めてください。');return new Date(s).toISOString();}
export function dateDefer(date:unknown,tz:string|null) {if(!tz)fail('timezone_required','先にタイムゾーンを確認してください。');const d=text(date,10);if(!/^\d{4}-\d\d-\d\d$/.test(d))fail('invalid_input','日付が不正です。');const target=Date.parse(d+'T09:00:00Z');if(!Number.isFinite(target)||new Date(target).toISOString().slice(0,10)!==d)fail('invalid_input','日付が不正です。');
 const fmt=new Intl.DateTimeFormat('sv-SE',{timeZone:tz,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'});
 // Search possible offsets, rejecting nonexistent/ambiguous wall times.
 const matches:number[]=[];for(let offset=-14*60;offset<=14*60;offset+=15){const n=target-offset*60000;if(fmt.format(n)===d+' 09:00:00')matches.push(n);}
 if(matches.length!==1)fail('ambiguous_time','このローカル時刻を一意に解決できません。時刻を明示してください。');return new Date(matches[0]).toISOString();}
/** Order is a nonnegative sibling rank, with ID as a deterministic tie breaker. */
export function actionOrder(value:unknown):number {if(!Number.isSafeInteger(value)||Number(value)<0)fail('invalid_input','順序は0以上の安全な整数で指定してください。');return Number(value);}
export function booleanFlag(value:unknown):boolean {if(typeof value!=='boolean')fail('invalid_input','Flagは真偽値で指定してください。');return value;}
/** Saved views contain strict AND predicates, never a display or order override. */
export function perspectiveFilter(value:unknown):PerspectiveFilter {
 const input=object(value);exact(input,['statuses','is_deferred','flagged','project_id','tag_id','include_descendants']);
 const filter:Mutable<PerspectiveFilter>={};
 if('statuses' in input){if(!Array.isArray(input.statuses)||input.statuses.some(v=>!['active','on-hold','completed','dropped'].includes(v))||new Set(input.statuses).size!==input.statuses.length)fail('invalid_input','statusesは重複のない状態の配列で指定してください。');filter.statuses=[...input.statuses] as ActionStatus[];}
 for(const key of ['is_deferred','flagged','include_descendants'] as const)if(key in input){if(typeof input[key]!=='boolean')fail('invalid_input',key+'は真偽値で指定してください。');filter[key]=input[key];}
 if('project_id' in input)filter.project_id=input.project_id===null?null:id(input.project_id);
 if('tag_id' in input)filter.tag_id=id(input.tag_id);
 return filter;
}
export function canonical(v:unknown):string {if(Array.isArray(v))return '['+v.map(canonical).join(',')+']';if(v&&typeof v==='object')return '{'+Object.keys(v).sort().map(k=>JSON.stringify(k)+':'+canonical((v as Record<string,unknown>)[k])).join(',')+'}';return JSON.stringify(v);}
