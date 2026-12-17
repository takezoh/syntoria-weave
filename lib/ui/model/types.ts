import type {Item,ItemPerspective,ItemTagAssignment,ItemThreadPost,Tag} from '../../data/types';
import type {CatalogDraft} from './catalog-drafts';
import type {Drafts, DraftValues} from './drafts';
import type {UiInteractionState} from './interaction';
import type {MovePayload} from './movement';
import type {TransientRecord} from './transient-create';
import type {OutlineProjection} from './outline';

export interface UiResult {
 operationId?:string;
 changedIds?:readonly string[];
 resolved?:{actions?:{id:string}[];project?:{id:string;created:boolean};tag?:{id:string;created:boolean}};
 posts?:readonly ItemThreadPost[];
}
/** An Action is an Item of type `action`, with the derived display fields the projection adds. */
export type UiActionRow=Item&{is_deferred:boolean;view:'normal'|'deferred'|'completed'|'cancelled';defer_reasons:{id:string;title:string;until:string;ancestor:boolean}[];project_path:string|null;tags:{id:string;name:string;path:string|null}[]};
/** A project is an Item of type `project`: its title, rank in `project_order` and its slash-joined path. */
/** A project always carries its rank: the domain writes `project_order` for every project row. */
export type UiProjectRow=Item&{project_order:number;path:string|null};
export type UiTagRow=Tag&{path:string|null};
/** The widget's read: Items partitioned by type, with the Tags, assignments and Views of the same revision. */
export interface UiSnapshot {revision:number;actions:UiActionRow[];projects:UiProjectRow[];tags:UiTagRow[];assignments:readonly ItemTagAssignment[];perspectives:readonly ItemPerspective[];list_scopes:Record<string,string[]>;result?:UiResult;retrieved_at:string;[key:string]:unknown}
export interface UiPreview {expectedRevision:number;kind:string;payload:Record<string,unknown>;[key:string]:unknown}
export type ReadStatus = 'idle'|'refreshing'|'ready'|'error';
export interface FeedbackTarget {kind:'action'|'project'|'tag';id:string}
export interface OperationNotice {id:number;text:string;undoOf:string|null;target:FeedbackTarget|null}
export interface AdvisoryNotice {id:number;kind:'info'|'error'|'verification';text:string;target:FeedbackTarget|null}
export interface ThreadReplyTarget {id:string;label:string}
/** One Item's loaded Thread: reads are paged, the draft and reply choice are local until posted. */
export interface UiThreadState {itemId:string;status:'loading'|'ready'|'error';posts:readonly ItemThreadPost[];nextId:string|null;loadingMore:boolean;error:string|null;draft:string;reply:ThreadReplyTarget|null}
export interface UiState {
 readStatus:ReadStatus;
 operationNotice:OperationNotice|null;
 advisoryNotice:AdvisoryNotice|null;
 pendingUndo:string|null;
 recoveryOpen:boolean;
 interaction:UiInteractionState;
 outline:OutlineProjection|null;
 transients:Record<string,TransientRecord>;
 drafts:Drafts;
 busy:boolean;
 saving:boolean;
 operationError:{key:string;message:string;temporaryId?:string}|null;
 data:UiSnapshot|null;
 view:string;
 unknown:({name:string;args:Readonly<Record<string,unknown>>;targetId?:string;captured?:Partial<DraftValues>})|null;
 createdActionId:string|null;
 retainedActionId:string|null;
 movedActionIds:string[];
 classificationIssue:{kind:'action_project'|'action_tag';payload:Record<string,unknown>;reason:string}|null;
 moveIssue:{payload:MovePayload;reason:string}|null;
 inspector:{kind:'action'|'project'|'tag';id:string}|null;
 catalogDrafts:Record<string,CatalogDraft>;
 catalogErrors:Record<string,string>;
 catalogConflicts:Record<string,string[]>;
 catalogCreated:{type:'project'|'tag';id:string;sequence:number;token:number;available?:boolean}|null;
 creationFocusId:string|null;
 fieldIssues:Record<string,{field:UiFieldIssue;message:string}>;
 saveErrors:Record<string,string>;
 conflicts:Record<string,string[]>;
 saveStatus:string;
 recoveryRequired:boolean;
 lastOperation:string|null;
 selectedId:string|null;
 reviewed:{p:UiPreview;draftId:string|null;captured:Partial<DraftValues>}|null;
 thread:UiThreadState|null;
}
export type DeepReadonly<T>=T extends (...args:never[])=>unknown?T:T extends object?{readonly [K in keyof T]:DeepReadonly<T[K]>}:T;
export type UiFieldIssue='due_at'|'deferUntil';
