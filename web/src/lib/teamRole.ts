// Whether a team member is signed in, for modules that must not import the store (it reads storage on load).
// The store keeps this in step with its `user`.
let member = false;

export const memberSession = () => member;
export function setMemberSession(value: boolean) { member = value; }
