import process from 'process';

const mode = Buffer.from(process.argv.slice(-4)[0], 'hex').toString();
switch (mode) {
    case 'empty':
        process.stdout.end();
        break;
    case 'hang':
        setInterval(() => {}, 1000);
        break;
    case 'partial':
        process.stdout.end('true');
        break;
    case 'malformed':
        process.stdout.end('null\n');
        break;
    case 'multiple':
        process.stdout.end('true\nfalse\n');
        break;
    case 'failed-after-reply':
    case 'failed-after-true':
        process.exitCode = 1;
        process.stdout.end(mode === 'failed-after-true' ? 'true\n' : 'false\n');
        break;
    case 'hang-after-reply':
        process.stdout.end('true\n');
        setInterval(() => {}, 1000);
        break;
    case 'valid':
        process.stdout.end('true\n');
        break;
    default:
        process.exit(23);
}
