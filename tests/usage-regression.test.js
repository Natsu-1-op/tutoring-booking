const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');

test('manual and automatic exam submissions cannot overlap', async () => {
    const script = source('exam_student.js');
    let release;
    let calls = 0;
    const context = vm.createContext({
        submitExamOnce: () => { calls++; return new Promise(resolve => { release = resolve; }); }
    });
    vm.runInContext(script.slice(script.indexOf('let examSubmissionInProgress'), script.indexOf('async function submitExamOnce')), context);
    const manual = context.triggerManualSubmit();
    await context.triggerManualSubmit(true);
    assert.equal(calls, 1);
    release();
    await manual;
    const retry = context.triggerManualSubmit();
    assert.equal(calls, 2);
    release();
    await retry;
});

test('booking, exam, and fee transactions retain the Firebase listener until the write settles', async () => {
    for (const [file, start, end] of [
        ['app.js', 'async function runBookingTransaction', 'async function releaseSlotAfterFailedBooking'],
        ['exam_student.js', 'async function runTransaction', '\n}'],
        ['money.html', 'async function runFeeTransaction', 'async function clearBookingFeeLink']
    ]) {
        const script = source(file);
        const begin = script.indexOf(start);
        const finish = script.indexOf(end, begin) + (end === '\n}' ? end.length : 0);
        const context = vm.createContext({});
        vm.runInContext(script.slice(begin, finish), context);
        const run = context[start.split(' ').at(-1)];
        let listener;
        const ref = {
            on(event, callback) { assert.equal(event, 'value'); listener = callback; callback(); },
            off(event, callback) { assert.equal(event, 'value'); assert.equal(callback, listener); listener = null; },
            async transaction(update) {
                await Promise.resolve();
                assert.ok(listener);
                assert.equal(update({ status: 'pending' }), 'submitted');
                return { committed: true };
            }
        };
        assert.equal((await run(ref, record => record.status === 'pending' ? 'submitted' : undefined)).committed, true);
        assert.equal(listener, null);
    }
});
