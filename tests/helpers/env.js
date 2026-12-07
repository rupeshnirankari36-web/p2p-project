'use strict';

/**
 * tests/helpers/env.js
 * Loaded first by every test file: PBKDF2 with 100k iterations is
 * deliberately slow, so the suite runs it with 1k. Production defaults
 * (100k) are unchanged.
 */
process.env.P2P_PBKDF2_ITERATIONS = process.env.P2P_PBKDF2_ITERATIONS || '1000';
