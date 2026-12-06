import {afterEach, expect, it, vi} from 'vitest';
import {ACCOUNT_SCOPE, CognitoError, changePassword, hasAccountScope, poolEndpoint, signInUrl, tokenTimes} from './cognito';

const b64 = (value: object) => btoa(JSON.stringify(value)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const token = (claims: object) => `${b64({alg: 'RS256'})}.${b64(claims)}.sig`;
const ISS = 'https://cognito-idp.us-east-1.amazonaws.com/us-east-1_Pool';

afterEach(() => { vi.restoreAllMocks(); sessionStorage.clear(); });

it('requests the account-management scope at sign-in', async () => {
  const url = new URL(await signInUrl({enabled: true, mode: 'cognito', domain: 'auth.example.com', client_id: 'client'}));
  expect(url.searchParams.get('scope')?.split(' ')).toContain(ACCOUNT_SCOPE);
});

it('derives the user-pool endpoint from the issuer and refuses other hosts', () => {
  expect(poolEndpoint(token({iss: ISS}))).toBe('https://cognito-idp.us-east-1.amazonaws.com');
  expect(() => poolEndpoint(token({iss: 'https://evil.example.com/pool'}))).toThrow();
  expect(() => poolEndpoint(token({iss: 'http://cognito-idp.us-east-1.amazonaws.com/pool'}))).toThrow();
});

it('detects whether the token carries the scope', () => {
  expect(hasAccountScope(token({scope: `openid ${ACCOUNT_SCOPE}`}))).toBe(true);
  expect(hasAccountScope(token({scope: 'openid email profile'}))).toBe(false);
  expect(hasAccountScope('not-a-token')).toBe(false);
});

it('reads sign-in time, expiry and groups', () => {
  const times = tokenTimes(token({auth_time: 1_800_000_000, exp: 1_800_003_600, 'cognito:groups': ['investigator']}));
  expect(times.issuedAt?.getTime()).toBe(1_800_000_000_000);
  expect(times.expiresAt?.getTime()).toBe(1_800_003_600_000);
  expect(times.groups).toEqual(['investigator']);
});

it('calls ChangePassword with the access token and maps Cognito errors', async () => {
  const access = token({iss: ISS, scope: ACCOUNT_SCOPE});
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('{}', {status: 200}));
  await changePassword(access, 'old', 'new-password-1');
  const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
  expect(url).toBe('https://cognito-idp.us-east-1.amazonaws.com/');
  expect((init.headers as Record<string, string>)['X-Amz-Target']).toBe('AWSCognitoIdentityProviderService.ChangePassword');
  expect(JSON.parse(String(init.body))).toEqual({AccessToken: access, PreviousPassword: 'old', ProposedPassword: 'new-password-1'});

  fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({__type: 'NotAuthorizedException', message: 'Incorrect username or password.'}), {status: 400}));
  await expect(changePassword(access, 'bad', 'new-password-1')).rejects.toMatchObject({code: 'NotAuthorizedException', message: 'Your current password is incorrect.'});

  fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({__type: 'NotAuthorizedException', message: 'Access Token does not have required scopes'}), {status: 400}));
  const missing: unknown = await changePassword(access, 'old', 'new-password-1').catch((error: unknown) => error);
  expect(missing).toBeInstanceOf(CognitoError);
  expect((missing as CognitoError).code).toBe('MissingScope');
});
