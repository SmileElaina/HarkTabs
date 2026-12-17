'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { harkSkinOn, harkPageMaySkin, sessionUser, harkSignedIn } = require('../themes');

const O = 'https://hark.com';
const USER = { user: { id: 'u1', email: 'x@example.com' } };

test('未登录：登录 / 注册 / 验证页和 auth 子域不套主题，就算有会话也不套', () => {
  for (const url of ['https://hark.com/login', 'https://hark.com/login?next=/chat', 'https://hark.com/signup', 'https://hark.com/sign-up',
    'https://hark.com/register', 'https://hark.com/verify-email?token=1', 'https://hark.com/verify', 'https://hark.com/set-password',
    'https://hark.com/reset-password', 'https://hark.com/api/auth/verify-email?token=1', 'https://hark.com/auth/callback',
    'https://auth.hark.com/', 'https://auth.hark.com/chat', 'https://accounts.google.com/o/oauth2/auth']) {
    assert.equal(harkPageMaySkin(url, O), false, url);
    assert.equal(harkSignedIn(url, USER, O), false, url);
    assert.equal(harkSkinOn(true, harkSignedIn(url, USER, O)), false, url);
  }
});

test('未登录：Hark 本站页面但会话里没有用户 / 查不到 / 出错，不套主题', () => {
  for (const s of [null, undefined, {}, { user: null }, { session: null, user: null }, { data: null }, { user: {} }, 'oops', 42])
    assert.equal(harkSkinOn(true, harkSignedIn('https://hark.com/chat', s, O)), false, JSON.stringify(s));
  assert.equal(harkSignedIn('about:blank', USER, O), false);
  assert.equal(harkSignedIn('chrome-error://chromewebdata/', USER, O), false);
  assert.equal(harkSignedIn('not a url', USER, O), false);
});

test('已登录：本站页面 + 会话里有用户，跟随总开关', () => {
  for (const url of ['https://hark.com/', 'https://hark.com/chat', 'https://hark.com/chat?c=1', 'https://hark.com/projects/abc', 'https://hark.com/settings', 'https://hark.com/loginx'])
    assert.equal(harkPageMaySkin(url, O), true, url);
  assert.equal(harkSignedIn('https://hark.com/chat', USER, O), true);
  assert.equal(harkSignedIn('https://hark.com/chat', { data: { user: { email: 'a@b.c' } } }, O), true); // data.user 形式
  assert.equal(harkSkinOn(true, harkSignedIn('https://hark.com/chat', USER, O)), true);
  assert.equal(sessionUser(USER).id, 'u1');
  // 自定义起始地址：按它的 origin 判断
  assert.equal(harkSignedIn('https://beta.hark.com/chat', USER, 'https://beta.hark.com/chat'), true);
  assert.equal(harkSignedIn('https://hark.com/chat', USER, 'https://beta.hark.com/chat'), false);
  assert.equal(harkSignedIn('https://www.hark.com/chat', USER, O), true); // www 前缀算同一站
  assert.equal(harkSignedIn('http://hark.com/chat', USER, O), false);
});

test('总开关关：已登录也不套', () => {
  assert.equal(harkSkinOn(false, true), false);
  assert.equal(harkSkinOn(undefined, true), false);
  assert.equal(harkSkinOn(false, false), false);
});

test('拿不准（没查过 / 查询中）一律不套', () => {
  for (const v of [undefined, null, 1, 'true', {}]) assert.equal(harkSkinOn(true, v), false, String(v));
});
