'use strict';

require('../helpers/env');

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

const { tmpDir, getFreePort, startTracker, stopProcess } = require('../helpers/harness');

const PIN = '445566';

/**
 * A 6-digit code is only a secret if guessing it is expensive. Ten wrong
 * codes from one address lock that address out for a while, and the lockout
 * also refuses the CORRECT code, so a script cannot keep trying.
 */
describe('room-code brute force guard', () => {
  let tracker;
  let port;

  const stateWithPin = (pin) =>
    fetch(`http://127.0.0.1:${port}/api/state`, { headers: { 'x-room-pin': pin } });

  before(async () => {
    port = await getFreePort();
    tracker = await startTracker({
      port,
      pin: PIN,
      stateFile: path.join(tmpDir('p2p-auth-guard-'), 'state.json'),
    });
  });

  after(async () => {
    await stopProcess(tracker);
  });

  it('locks an address out after repeated wrong room codes', async () => {
    let locked = null;
    for (let attempt = 1; attempt <= 14; attempt += 1) {
      const response = await stateWithPin('999999');
      if (response.status === 429) {
        locked = { attempt, response };
        break;
      }
      assert.equal(response.status, 401, 'a wrong code is unauthorised before the lockout');
    }

    assert.ok(locked, 'the guard must eventually answer 429');
    assert.ok(locked.attempt <= 12, `lockout only began at attempt ${locked.attempt}`);
    assert.ok(Number(locked.response.headers.get('retry-after')) > 0, 'Retry-After is documented');

    // The lockout is about the address, not the guess: even the real code
    // waits, which is what makes online guessing pointless.
    const correct = await stateWithPin(PIN);
    assert.equal(correct.status, 429);
  });
});
