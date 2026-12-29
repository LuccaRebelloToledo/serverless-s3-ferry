import { S3FerryError } from './s3Ferry';

export class StackOutputError extends S3FerryError {
  constructor(message: string) {
    super(message);
    this.name = 'StackOutputError';
  }
}

/** The stack was read, and it does not have the output */
export class MissingStackOutputError extends StackOutputError {
  constructor(message: string) {
    super(message);
    this.name = 'MissingStackOutputError';
  }
}
