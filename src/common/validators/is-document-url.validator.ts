import { registerDecorator, ValidationOptions, isURL } from 'class-validator';

const INTERNAL_DOCUMENT_PATH_REGEX =
  /^\/api\/v1\/uploads\/document\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(pdf|doc|docx|jpg|jpeg|png|webp)$/i;

export function IsDocumentUrl(validationOptions?: ValidationOptions) {
  return function (object: object, propertyName: string) {
    registerDecorator({
      name: 'isDocumentUrl',
      target: object.constructor,
      propertyName,
      options: validationOptions,
      validator: {
        validate(value: unknown): boolean {
          if (typeof value !== 'string') {
            return false;
          }
          if (INTERNAL_DOCUMENT_PATH_REGEX.test(value)) {
            return true;
          }
          return isURL(value, {
            protocols: ['http', 'https'],
            require_protocol: true,
          });
        },
        defaultMessage(): string {
          return `${propertyName} must be a valid http(s) URL or internal document path (/api/v1/uploads/document/...)`;
        },
      },
    });
  };
}
