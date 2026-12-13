# L021-not

Negation: `not expr` holds exactly when `expr` is undefined or false, and `not { … }` negates a whole body.
Nothing inside a negation binds outside it. A variable a negated literal reads is bound by a positive literal
of the same body first, wherever that literal stands, as OPA's safety reordering has it.
