export function mutationBlocked(busy:boolean,unknown:unknown):boolean {return busy||Boolean(unknown);}
/**
 * Completion commands are queued by the controller and sent one at a time, each against the revision the previous save produced,
 * so a save in progress does not block them. Only an unresolved outcome (or a required refresh) does.
 */
export function completionBlocked(unknown:unknown,recoveryRequired:boolean):boolean {return Boolean(unknown)||recoveryRequired;}
export function hasUnsavedChanges(unknown:unknown,drafts:Readonly<Record<string,{dirty:boolean}>>,title:string):boolean {
 return Boolean(unknown)||Object.values(drafts).some(draft=>draft.dirty)||Boolean(title);
}

/** Selection is independent from membership; missing targets retain an accessible proposal route. */
export function editorSelection(selectedId:string|null,drafts:Readonly<Record<string,{dirty:boolean}>>,actionIds:readonly string[],visibleIds:readonly string[]) {
 const retainedIds=Object.keys(drafts).filter(id=>drafts[id].dirty&&!visibleIds.includes(id));
 return {selectedId,retainedIds,retainedSelected:Boolean(selectedId&&retainedIds.includes(selectedId)),targetAvailable:Boolean(selectedId&&actionIds.includes(selectedId)),canMutate:Boolean(selectedId&&actionIds.includes(selectedId))};
}
