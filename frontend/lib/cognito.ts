// Cognito Hosted UI sign-in (authorization code + PKCE, public app client, no client secret).
// The backend verifies every access token; nothing here grants access by itself.
import type {AuthConfig, Role} from './api';

const VERIFIER = 'deeptrace_pkce_verifier';
const STATE = 'deeptrace_pkce_state';
export const REFRESH = 'deeptrace_refresh_token';

// Highest-privilege group wins, matching backend/deeptrace/auth.py COGNITO_ROLE_GROUPS.
const GROUP_ROLES: Role[] = ['administrator','investigator','analyst'];

// aws.cognito.signin.user.admin lets the signed-in user read their own attributes, change their password and
// sign out of every device with their access token. The app client must allow it (Cognito console → app client
// → Login pages → OpenID Connect scopes); tokens issued before it was added lack it until the next sign-in.
export const ACCOUNT_SCOPE='aws.cognito.signin.user.admin';
const BASIC_SCOPES='openid email profile';
const SCOPES=`${BASIC_SCOPES} ${ACCOUNT_SCOPE}`;
// Set for this tab once Cognito answers invalid_scope (the app client does not allow ACCOUNT_SCOPE): sign-in then asks
// only for the basic scopes, so a missing console setting costs the Settings features, not sign-in itself.
const SCOPE_FALLBACK='deeptrace_account_scope_rejected';

export function accountScopeRejected():boolean {
  return sessionStorage.getItem(SCOPE_FALLBACK)==='true';
}

export function rejectAccountScope():void {
  sessionStorage.setItem(SCOPE_FALLBACK,'true');
}

export interface CognitoTokens {access_token:string; refresh_token?:string; expires_in:number}

export function hostedUi(config:AuthConfig):string {
  const domain=(config.domain??'').trim().replace(/\/+$/,'');
  if(!domain||!config.client_id)throw new Error('Cognito sign-in is not fully configured on the API.');
  return domain.startsWith('https://')?domain:`https://${domain}`;
}

export function redirectUri(config:AuthConfig):string {
  return config.redirect_uri||`${window.location.origin}/auth/callback/`;
}

export function roleFromGroups(groups:unknown):Role|null {
  if(!Array.isArray(groups))return null;
  return GROUP_ROLES.find(role=>groups.includes(role))??'analyst';
}

function base64url(bytes:Uint8Array):string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
}

function randomString(size=32):string {
  return base64url(crypto.getRandomValues(new Uint8Array(size)));
}

export async function signInUrl(config:AuthConfig):Promise<string> {
  const verifier=randomString(48);
  const state=randomString(16);
  const challenge=base64url(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(verifier))));
  sessionStorage.setItem(VERIFIER,verifier);
  sessionStorage.setItem(STATE,state);
  const params=new URLSearchParams({
    response_type:'code', client_id:config.client_id!, redirect_uri:redirectUri(config),
    scope:accountScopeRejected()?BASIC_SCOPES:SCOPES, state, code_challenge_method:'S256', code_challenge:challenge,
  });
  return `${hostedUi(config)}/oauth2/authorize?${params}`;
}

async function tokenRequest(config:AuthConfig, body:Record<string,string>):Promise<CognitoTokens> {
  const response=await fetch(`${hostedUi(config)}/oauth2/token`,{
    method:'POST', headers:{'Content-Type':'application/x-www-form-urlencoded'},
    body:new URLSearchParams({client_id:config.client_id!,...body}),
  });
  const data=await response.json().catch(()=>({}));
  if(!response.ok||typeof data.access_token!=='string')throw new Error('Sign-in could not be completed. Try again.');
  return data as CognitoTokens;
}

export async function exchangeCode(config:AuthConfig, code:string, state:string|null):Promise<CognitoTokens> {
  const verifier=sessionStorage.getItem(VERIFIER);
  const expected=sessionStorage.getItem(STATE);
  sessionStorage.removeItem(VERIFIER);
  sessionStorage.removeItem(STATE);
  if(!verifier||!expected||state!==expected)throw new Error('Sign-in session expired or did not match. Start sign-in again.');
  return tokenRequest(config,{grant_type:'authorization_code',code,redirect_uri:redirectUri(config),code_verifier:verifier});
}

export function refreshTokens(config:AuthConfig, refreshToken:string):Promise<CognitoTokens> {
  return tokenRequest(config,{grant_type:'refresh_token',refresh_token:refreshToken});
}

export function signOutUrl(config:AuthConfig):string {
  const params=new URLSearchParams({client_id:config.client_id!,logout_uri:config.logout_uri||`${window.location.origin}/signin/`});
  return `${hostedUi(config)}/logout?${params}`;
}

// ---- Self-service account calls (Cognito user-pool API, authorized by the user's own access token) ----

function claims(token:string):Record<string,unknown> {
  const part=token.split('.')[1]??'';
  const normalized=part.replace(/-/g,'+').replace(/_/g,'/');
  return JSON.parse(atob(normalized.padEnd(Math.ceil(normalized.length/4)*4,'=')));
}

/** The user-pool API endpoint, from the token's issuer (https://cognito-idp.<region>.amazonaws.com/<pool>). */
export function poolEndpoint(token:string):string {
  const issuer=claims(token).iss;
  if(typeof issuer!=='string')throw new Error('This session is not a Cognito session.');
  const url=new URL(issuer);
  if(url.protocol!=='https:'||!/^cognito-idp\.[a-z0-9-]+\.amazonaws\.com$/.test(url.hostname))throw new Error('Unexpected token issuer.');
  return url.origin;
}

export function hasAccountScope(token:string):boolean {
  try{
    const scope=claims(token).scope;
    return typeof scope==='string'&&scope.split(' ').includes(ACCOUNT_SCOPE);
  }catch{return false;}
}

export class CognitoError extends Error {
  constructor(public code:string, message:string){super(message);}
}

const FRIENDLY:Record<string,string>={
  NotAuthorizedException:'Your current password is incorrect.',
  InvalidPasswordException:'The new password does not meet the password policy.',
  InvalidParameterException:'The new password does not meet the password policy.',
  LimitExceededException:'Too many attempts. Wait a few minutes, then try again.',
  TooManyRequestsException:'Too many attempts. Wait a few minutes, then try again.',
  PasswordResetRequiredException:'A password reset is required. Use “Forgot password” on the sign-in page.',
};

async function poolCall<T>(token:string, action:string, body:Record<string,unknown>):Promise<T> {
  const response=await fetch(`${poolEndpoint(token)}/`,{
    method:'POST',
    headers:{'Content-Type':'application/x-amz-json-1.1','X-Amz-Target':`AWSCognitoIdentityProviderService.${action}`},
    body:JSON.stringify({AccessToken:token,...body}),
  });
  const data=await response.json().catch(()=>({}));
  if(!response.ok){
    const code=String(data.__type??'').split('#').pop()||'UnknownError';
    const raw=String(data.message??data.Message??'');
    if(/required scopes/i.test(raw))throw new CognitoError('MissingScope','Sign out and sign in again to manage account security.');
    if(code==='NotAuthorizedException'&&/(expired|revoked)/i.test(raw))throw new CognitoError('SessionEnded','Your session has ended. Sign in again.');
    throw new CognitoError(code,FRIENDLY[code]??(raw||'Cognito could not complete the request.'));
  }
  return data as T;
}

export interface CognitoUser {
  username:string;
  attributes:Record<string,string>;
  mfaMethods:string[];
  preferredMfa:string|null;
}

export async function getCognitoUser(token:string):Promise<CognitoUser> {
  const data=await poolCall<{Username:string;UserAttributes?:{Name:string;Value:string}[];UserMFASettingList?:string[];PreferredMfaSetting?:string}>(token,'GetUser',{});
  return {
    username:data.Username,
    attributes:Object.fromEntries((data.UserAttributes??[]).map(item=>[item.Name,item.Value])),
    mfaMethods:data.UserMFASettingList??[],
    preferredMfa:data.PreferredMfaSetting??null,
  };
}

export function changePassword(token:string, previous:string, proposed:string):Promise<unknown> {
  return poolCall(token,'ChangePassword',{PreviousPassword:previous,ProposedPassword:proposed});
}

/** Revokes every refresh token for this user, on all devices. Access tokens already issued stay valid until they expire. */
export function globalSignOut(token:string):Promise<unknown> {
  return poolCall(token,'GlobalSignOut',{});
}

export function tokenTimes(token:string|null):{issuedAt:Date|null;expiresAt:Date|null;groups:string[]} {
  if(!token)return {issuedAt:null,expiresAt:null,groups:[]};
  try{
    const payload=claims(token);
    const at=(value:unknown)=>typeof value==='number'?new Date(value*1000):null;
    const groups=Array.isArray(payload['cognito:groups'])?(payload['cognito:groups'] as unknown[]).map(String):[];
    return {issuedAt:at(payload.auth_time??payload.iat),expiresAt:at(payload.exp),groups};
  }catch{return {issuedAt:null,expiresAt:null,groups:[]};}
}
