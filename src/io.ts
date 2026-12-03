/** Streams a command uses instead of touching the process directly. */
export interface ProgramIO {
  writeOut: (text: string) => void;
  writeErr: (text: string) => void;
}

export const processIO: ProgramIO = {
  writeOut: (text) => {
    process.stdout.write(text);
  },
  writeErr: (text) => {
    process.stderr.write(text);
  },
};
