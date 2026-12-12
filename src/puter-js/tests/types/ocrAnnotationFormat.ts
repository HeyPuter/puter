import type { Puter } from '../../index.js';

const schema = { type: 'object', properties: { total: { type: 'number' } } };

export const annotate = async (puter: Puter): Promise<void> => {
    await puter.ai.img2txt('invoice.png', {
        model: 'mistral-ocr-latest',
        documentAnnotationFormat: { type: 'json_schema', json_schema: { name: 'invoice', schema } },
    });
    await puter.ai.img2txt('invoice.png', {
        model: 'mistral-ocr-latest',
        documentAnnotationFormat: { json_schema: { schemaDefinition: schema, strict: true } },
    });
    await puter.ai.img2txt('invoice.png', {
        model: 'mistral-ocr-latest',
        bboxAnnotationFormat: { jsonSchema: { schema, description: 'Each figure' } },
    });
    await puter.ai.img2txt('invoice.png', {
        model: 'mistral-ocr-latest',
        bboxAnnotationFormat: { type: 'json_schema', jsonSchema: { name: 'figure', schemaDefinition: schema } },
    });
    // @ts-expect-error The schema is required.
    await puter.ai.img2txt('invoice.png', {
        model: 'mistral-ocr-latest',
        documentAnnotationFormat: { json_schema: { name: 'invoice' } },
    });
    // @ts-expect-error The only format type is 'json_schema'.
    await puter.ai.img2txt('invoice.png', {
        model: 'mistral-ocr-latest',
        documentAnnotationFormat: { type: 'json_object', json_schema: { schema } },
    });
    // @ts-expect-error The format needs a json_schema or jsonSchema.
    await puter.ai.img2txt('invoice.png', {
        model: 'mistral-ocr-latest',
        documentAnnotationFormat: { type: 'json_schema' },
    });
    // @ts-expect-error With both spellings, json_schema would be ignored.
    await puter.ai.img2txt('invoice.png', {
        model: 'mistral-ocr-latest',
        documentAnnotationFormat: { json_schema: { schema }, jsonSchema: { schema } },
    });
    // @ts-expect-error With both spellings, schema would be ignored.
    await puter.ai.img2txt('invoice.png', {
        model: 'mistral-ocr-latest',
        documentAnnotationFormat: { json_schema: { schema, schemaDefinition: schema } },
    });
};
