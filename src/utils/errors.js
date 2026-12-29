export class ValidationError extends Error {
    constructor(message) {
        super(message);
        this.name = "ValidationError";
    }
}

export class BroadcastError extends Error {
    constructor(message) {
        super(message);
        this.name = "BroadcastError";
    }
}

export class TransactionExpiryMismatchError extends BroadcastError {
    constructor() {
        super('RPC and validator disagree on transaction expiry. Retry after synchronization.');
        this.name = 'TransactionExpiryMismatchError';
    }
}

export class TxvUnavailableError extends Error {
    constructor() {
        super('TXV is temporarily unavailable. Retry after synchronization.');
        this.name = 'TxvUnavailableError';
    }
}

export class NotFoundError extends Error {
    constructor(message) {
        super(message);
        this.name = "NotFoundError";
    }
}
