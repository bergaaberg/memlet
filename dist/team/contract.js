export const kinds = ["fact", "procedure", "decision", "episode", "working"];
export class TeamError extends Error {
    constructor(code) {
        super(code);
        this.code = code;
    }
}
