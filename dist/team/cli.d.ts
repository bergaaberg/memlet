export declare const CLI_EXIT_CODES: {
    readonly ok: 0;
    readonly error: 1;
    readonly invalid: 2;
    readonly unauthorized: 3;
    readonly missing: 4;
    readonly conflict: 5;
    readonly full: 6;
    readonly unsupported: 7;
};
export type TeamCliConfig = {
    url: string;
    token: string;
    basePath?: string;
};
export type TeamCliIO = {
    argv: readonly string[];
    env?: Readonly<Record<string, string | undefined>>;
    readStdin?: () => Promise<string>;
    readConfig?: (path?: string) => Promise<TeamCliConfig | null>;
    stdout: (line: string) => void;
    stderr: (line: string) => void;
    fetch?: typeof fetch;
};
export declare function runTeamCli(io: TeamCliIO): Promise<number>;
