import * as React from "react"
import { Input as InputPrimitive } from "@ui-sdk/react/input"
import { cn } from "cn"

const inputClassName =
  "h-9 w-full min-w-0 rounded-lg border border-input bg-transparent px-3 py-1 text-base transition-[border-color,box-shadow,background-color] outline-none file:inline-flex file:h-7 file:border-0 file:bg-transparent file:text-sm file:font-medium file:text-foreground placeholder:text-muted-foreground user-invalid:border-destructive user-invalid:ring-2 user-invalid:ring-destructive/15 focus-visible:border-foreground/30 focus-visible:ring-2 focus-visible:ring-foreground/[0.06] user-invalid:focus-visible:border-destructive user-invalid:focus-visible:ring-destructive/25 disabled:pointer-events-none disabled:cursor-not-allowed disabled:bg-input/50 disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-2 aria-invalid:ring-destructive/15 aria-invalid:focus-visible:border-destructive aria-invalid:focus-visible:ring-destructive/25 dark:bg-input/30 dark:focus-visible:border-white/30 dark:focus-visible:ring-white/[0.07] dark:user-invalid:border-destructive/50 dark:user-invalid:ring-destructive/25 dark:user-invalid:focus-visible:ring-destructive/35 dark:disabled:bg-input/80 dark:aria-invalid:border-destructive/50 dark:aria-invalid:ring-destructive/25 dark:aria-invalid:focus-visible:ring-destructive/35 md:pointer-fine:text-sm [[readonly]]:bg-muted/50"

function Input({
  className,
  ...props
}: Omit<React.ComponentProps<typeof InputPrimitive>, "className"> & {
  className?: string
}) {
  return <InputPrimitive className={cn(inputClassName, className)} {...props} />
}

export { Input, inputClassName }
