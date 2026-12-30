import process from 'process';

const mode = Buffer.from(process.argv.slice(-4)[0], 'hex').toString();
switch (mode) {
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
        process.exitCode = 1;
        process.stdout.end('false\n');
        break;
    case 'valid':
        process.stdout.end('true\n');
        break;
    default:
        process.exit(23);
}
