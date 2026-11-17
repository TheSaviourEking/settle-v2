import { useId, type InputHTMLAttributes } from "react";

export interface FieldProps extends Omit<InputHTMLAttributes<HTMLInputElement>, "id"> {
  label: string;
  hint?: string;
  /** Failure copy; says where the money is and what happens next. */
  error?: string;
}

export function Field({ label, hint, error, className, ...rest }: FieldProps) {
  const id = useId();
  const noteId = `${id}-note`;
  const note = error ?? hint;
  return (
    <div className={className ? `stl-field ${className}` : "stl-field"}>
      <label className="stl-field-label" htmlFor={id}>
        {label}
      </label>
      <input
        id={id}
        className="stl-field-input"
        aria-invalid={error ? true : undefined}
        aria-describedby={note ? noteId : undefined}
        {...rest}
      />
      {note ? (
        <p id={noteId} className={error ? "stl-field-note stl-field-error" : "stl-field-note"} role={error ? "alert" : undefined}>
          {note}
        </p>
      ) : null}
    </div>
  );
}
